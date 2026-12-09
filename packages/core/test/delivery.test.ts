// Webhook delivery semantics (dedupe, replay, ordering) and the transactional contract of
// library writes on a shared connection.
import { describe, expect, it } from 'vitest';

import { ConfigError, type EffectHandler, memoryStorage, Outbox, TsError } from '@tskit/core';

import { storages } from '../../kysely/test/storages.js';
import { actionBody, type App, config as harnessConfig, coopError, deliver, makeApp, signBody } from './harness.js';
const user = (id: string) => ({ entity: 'user', id });
const postRef = { entity: 'post', id: 'p_1' };
const post = { id: 'p_1', typeId: 'T_post' };
const photo = { id: 'ph_1', typeId: 'T_photo' };
// Coop's Ignore body carries the item data it stored for the job: here, the harness item as first submitted.
const author = { id: 'u_author', typeId: 'T_user' };
const coopData: Record<string, Record<string, unknown>> = {
  T_post: { title: 'Cheap watches', body: 'buy now', author },
  T_photo: { caption: 'sunset', owner: author, image: { url: 'http://app.test/media/ph_1.png', hashes: {}, matchedBanks: [] } },
  T_user: { username: 'author' },
};
const ignoreBody = (item: { id: string; typeId: string }, data = coopData[item.typeId]) => JSON.stringify({ ...item, data });
const appealBody = (appealId: string, item: { id: string; typeId: string }, decision = 'ACCEPT') =>
  JSON.stringify({ appealId, appealDecision: decision, item, appealedBy: { id: 'u_author', typeId: 'T_user' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every effect the harness config names, recording calls; `wrap` can replace any of them. */
function effects(log: string[], wrap: Record<string, EffectHandler> = {}): Record<string, EffectHandler> {
  const names = ['remove', 'restore', 'suspend', 'unsuspend', 'warn', 'hold', 'approve', 'ban'];
  return Object.fromEntries(names.map((n) => [n, wrap[n] ?? ((c) => void log.push(`${n} ${c.ref.entity}:${c.ref.id}`))]));
}

describe.each(storages)('webhook delivery with %s storage', (_name, makeStorage) => {
  const setup = async (overrides = {}) => makeApp({ storage: await makeStorage(), overrides });

  async function submitted(app: App, ref: { entity: string; id: string }) {
    await app.ts.submit(ref);
    await app.ts.outbox.drain();
  }

  async function appealAccepted(app: App, item: { id: string; typeId: string }, effect: string) {
    const enf = (await app.ts.enforcementsFor(user('u_author'))).find((e) => e.effect === effect && !e.reversedAt)!;
    const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'please' });
    await app.ts.outbox.drain();
    expect((await deliver(app.ts, appealBody(appeal.id, item))).body.outcome).toMatch(/^appeal accepted/);
  }

  describe('ordering guard: rules vs. moderator decisions', () => {
    it('after a dismiss, a rule hit on a newer version of the item applies', async () => {
      const app = await setup();
      await submitted(app, postRef);
      await deliver(app.ts, ignoreBody(post));
      const scam = actionBody({ effect: 'remove', item: post, rule: 'Scam phrase' });
      // Same version the moderator reviewed: their decision stands.
      expect((await deliver(app.ts, scam)).body.outcome).toBe('ignored: moderator decision stands');
      // The author edits the post afterwards; Coop's rule fires on the new version.
      app.db.posts.get('p_1')!.body = 'free-crypto-giveaway';
      await submitted(app, postRef);
      expect((await deliver(app.ts, scam)).body.outcome).toBe('applied remove');
      expect(app.db.posts.get('p_1')!.removed).toBe(true);
    });

    it('after a moderator decision is reversed on appeal, rules act on newer versions again', async () => {
      const app = await setup();
      await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
      await appealAccepted(app, post, 'remove');
      app.db.posts.get('p_1')!.body = 'free-crypto-giveaway';
      await submitted(app, postRef);
      const rule = actionBody({ effect: 'remove', item: post, rule: 'Scam phrase', policies: [{ id: 'P_harassment', name: 'Harassment' }] });
      expect((await deliver(app.ts, rule)).body.outcome).toBe('applied remove');
      expect((await app.ts.status(postRef)).state).toBe('removed');
    });

    it('a version submitted before the moderator decided does not let a late rule hit through', async () => {
      const app = await setup();
      await submitted(app, postRef);
      await deliver(app.ts, actionBody({ effect: 'warn', item: post, moderator: true }));
      expect((await deliver(app.ts, actionBody({ effect: 'remove', item: post, rule: 'Scam phrase' }))).body.outcome).toBe(
        'ignored: moderator decision stands',
      );
    });

    it('a rule hit on an edited version that arrives while the version is still being sent applies', async () => {
      const app = await setup();
      await submitted(app, postRef);
      await deliver(app.ts, ignoreBody(post));
      let release!: () => void;
      const submitItems = app.coop.submitItems.bind(app.coop);
      // Coop answers /items/async after queueing; its rules can call back before the answer arrives.
      app.coop.submitItems = async (input) => {
        await new Promise<void>((r) => (release = r));
        return submitItems(input);
      };
      app.db.posts.get('p_1')!.body = 'free-crypto-giveaway';
      await app.ts.submit(postRef);
      const drained = app.ts.outbox.drain();
      await sleep(5);
      expect((await deliver(app.ts, actionBody({ effect: 'remove', item: post, rule: 'Scam phrase' }))).body.outcome).toBe('applied remove');
      release();
      await drained;
    });

    it("an Ignore on the user holds back strike actions from posts Coop had before it, not from later ones", async () => {
      const app = await setup();
      await submitted(app, postRef);
      await deliver(app.ts, ignoreBody({ id: 'u_author', typeId: 'T_user' }));
      const strikes = actionBody({ effect: 'suspend', item: post, rule: 'Strikes' });
      expect((await deliver(app.ts, strikes)).body.outcome).toBe('ignored: moderator decision stands');
      await submitted(app, postRef);
      expect((await deliver(app.ts, strikes)).body.outcome).toBe('applied suspend');
      expect(app.db.users.get('u_author')!.suspended).toBe(true);
    });
  });

  describe('Ignore and item versions', () => {
    const photoRef = { entity: 'photo', id: 'ph_1' };
    // Coop returns media fields transformed, and the app's media URLs are re-signed per submission.
    const coopIgnore = (caption: string, sig: string) =>
      JSON.stringify({
        ...photo,
        data: { caption, owner: { id: 'u_author', typeId: 'T_user' }, image: { url: `http://app.test/media/ph_1.png?sig=${sig}`, hashes: { pdq: 'f0' }, matchedBanks: [] } },
      });

    it.each(['2026-12-01T10:00:00Z', '2026-12-01T12:00:00+02:00', '2026-12-01 10:00:00', new Date(Date.UTC(2026, 11, 1, 10))])(
      'a genuine Ignore on a post with a datetime given as %s is a full dismiss',
      async (createdAt) => {
        const app = await setup();
        const refused: string[] = [];
        app.ts.on('webhook.refused', (e) => void refused.push(e.reason));
        Object.assign(app.db.posts.get('p_1')!, { createdAt });
        await submitted(app, postRef);
        await app.ts.report({ reporter: user('u_rep'), target: postRef, policy: 'spam' });
        await app.ts.outbox.drain();
        // Coop stores the datetime as toISOString() and sends that back.
        const ignore = ignoreBody(post, { ...coopData.T_post, createdAt: '2026-12-01T10:00:00.000Z' });
        expect((await deliver(app.ts, ignore)).body.outcome).toBe('dismissed; resolved 1 report(s)');
        expect(refused).toEqual([]);
        expect((await deliver(app.ts, actionBody({ effect: 'remove', item: post, rule: 'Scam phrase' }))).body.outcome).toBe(
          'ignored: moderator decision stands',
        );
      },
    );

    it("an Ignore about the version before the owner deleted the item is still the item's current version", async () => {
      const app = await setup();
      await submitted(app, postRef);
      app.db.posts.get('p_1')!.deleted = true;
      await submitted(app, postRef);
      expect((await deliver(app.ts, ignoreBody(post))).body.outcome).toBe('dismissed; resolved 0 report(s)');
    });

    it('an edit that only clears a field is a newer version', async () => {
      const app = await setup();
      await submitted(app, photoRef);
      Object.assign(app.db.photos.get('ph_1')!, { caption: null });
      await submitted(app, photoRef);
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      expect((await deliver(app.ts, coopIgnore('sunset', 'a'))).body.outcome).toBe('dismissed an older version; resolved 0 report(s)');
      expect((await app.ts.status(photoRef)).state).toBe('held');
    });

    it('a version Coop rejected is not the latest version: a genuine Ignore on the one before is a full dismiss', async () => {
      const app = await setup();
      await submitted(app, photoRef);
      app.db.photos.get('ph_1')!.caption = 'edited';
      app.coop.failWith = coopError(400);
      await submitted(app, photoRef);
      app.coop.failWith = null;
      expect(await app.ts.outbox.parked()).toHaveLength(1);
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      expect((await deliver(app.ts, coopIgnore('sunset', 'a'))).body.outcome).toBe('dismissed; resolved 0 report(s); lifted 1 hold(s)');
      expect((await app.ts.status(photoRef)).state).toBe('published');
    });

    it("a late Ignore about an older version leaves the gate hold of the version after it", async () => {
      const app = await setup();
      await submitted(app, photoRef);
      // The documented flow: the gate checks the new version, then the app submits it.
      app.db.photos.get('ph_1')!.caption = 'edited';
      await app.ts.recordEnforcement({ ref: photoRef, effect: 'gate:hold', state: 'held', by: 'gate' });
      await submitted(app, photoRef);
      expect((await deliver(app.ts, coopIgnore('sunset', 'a'))).body.outcome).toBe('dismissed an older version; resolved 0 report(s)');
      expect((await app.ts.status(photoRef)).state).toBe('held');
    });

    it("a late Ignore about an older version lifts that version's own gate hold", async () => {
      const app = await setup();
      await app.ts.recordEnforcement({ ref: photoRef, effect: 'gate:hold', state: 'held', by: 'gate' });
      await submitted(app, photoRef);
      app.db.photos.get('ph_1')!.caption = 'edited';
      await submitted(app, photoRef);
      expect((await deliver(app.ts, coopIgnore('sunset', 'a'))).body.outcome).toBe('dismissed an older version; resolved 0 report(s); lifted 1 hold(s)');
      expect((await app.ts.status(photoRef)).state).toBe('published');
    });

    it('a late Ignore about the first of three versions leaves a hold placed on the second', async () => {
      const app = await setup();
      await submitted(app, photoRef);
      app.db.photos.get('ph_1')!.caption = 'second';
      await submitted(app, photoRef);
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      app.db.photos.get('ph_1')!.caption = 'third';
      await submitted(app, photoRef);
      expect((await deliver(app.ts, coopIgnore('sunset', 'a'))).body.outcome).toBe('dismissed an older version; resolved 0 report(s)');
      expect((await app.ts.status(photoRef)).state).toBe('held');
    });

    it("a version an effect submitted (a suspension) doesn't make a moderator's Ignore look stale", async () => {
      const userRef = user('u_author');
      const withSuspended = { ...harnessConfig, entities: { ...harnessConfig.entities, user: { kind: 'user' as const, fields: { username: 'string!', suspended: 'boolean' } } } };
      const app: App = await setup({
        config: withSuspended,
        effects: effects([], {
          // Like the forum: the effect records the suspension and re-submits the user.
          suspend: async (c) => {
            app.db.users.get(c.ref.id)!.suspended = true;
            await c.ts.submit(c.ref);
          },
        }),
      });
      const refused: string[] = [];
      app.ts.on('webhook.refused', (e) => void refused.push(e.reason));
      await submitted(app, userRef);
      await deliver(app.ts, actionBody({ effect: 'suspend', item: { id: 'u_author', typeId: 'T_user' }, moderator: true }));
      await app.ts.outbox.drain();
      expect((await app.ts.storage.find('outbox', { orderKey: 'item:user:u_author' })).map((r) => Boolean(r.byEffect))).toEqual([false, true]);
      // A job on the user opened before the suspension, ignored after it.
      expect((await deliver(app.ts, ignoreBody({ id: 'u_author', typeId: 'T_user' }))).body.outcome).toBe('dismissed; resolved 0 report(s)');
      expect(refused).toEqual([]);
    });

    it('an Ignore about a version an effect submitted (a report on a suspended user) is a full dismiss', async () => {
      const userRef = user('u_author');
      const withSuspended = { ...harnessConfig, entities: { ...harnessConfig.entities, user: { kind: 'user' as const, fields: { username: 'string!', suspended: 'boolean' } } } };
      const app: App = await setup({
        config: withSuspended,
        effects: effects([], {
          suspend: async (c) => {
            app.db.users.get(c.ref.id)!.suspended = true;
            await c.ts.submit(c.ref);
          },
        }),
      });
      const refused: string[] = [];
      app.ts.on('webhook.refused', (e) => void refused.push(e.reason));
      await submitted(app, userRef);
      await deliver(app.ts, actionBody({ effect: 'suspend', item: { id: 'u_author', typeId: 'T_user' }, moderator: true }));
      await app.ts.outbox.drain();
      await app.ts.report({ reporter: user('u_rep'), target: userRef, policy: 'spam' });
      await app.ts.outbox.drain();
      // Coop's job is about the suspended user, as the effect submitted it.
      const ignore = ignoreBody({ id: 'u_author', typeId: 'T_user' }, { username: 'author', suspended: true });
      expect((await deliver(app.ts, ignore)).body.outcome).toBe('dismissed; resolved 1 report(s)');
      expect(refused).toEqual([]);
    });

    it('an older-version Ignore that fails and is retried is reported as refused once', async () => {
      let fail = true;
      const app = await setup({
        effects: effects([], {
          approve: () => {
            if (fail) {
              fail = false;
              throw new Error('db locked');
            }
          },
        }),
      });
      const refused: string[] = [];
      app.ts.on('webhook.refused', (e) => void refused.push(e.reason));
      await submitted(app, photoRef);
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      app.db.photos.get('ph_1')!.caption = 'edited';
      await submitted(app, photoRef);
      const ignore = coopIgnore('sunset', 'a');
      expect((await deliver(app.ts, ignore)).status).toBe(500);
      expect(refused).toEqual([]);
      expect((await deliver(app.ts, ignore)).body.outcome).toBe('dismissed an older version; resolved 0 report(s); lifted 1 hold(s)');
      expect(refused).toHaveLength(1);
    });

    it("an Ignore whose data is the item's current version is a full dismiss", async () => {
      const app = await setup();
      await submitted(app, photoRef);
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      expect((await deliver(app.ts, coopIgnore('sunset', 'a'))).body.outcome).toBe('dismissed; resolved 0 report(s); lifted 1 hold(s)');
      expect((await app.ts.status(photoRef)).state).toBe('published');
      // The dismiss stands against rule hits on that version.
      expect((await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Other terms' }))).body.outcome).toBe('ignored: moderator decision stands');
    });

    it('a replayed Ignore for an older version leaves the hold and report on the current version alone', async () => {
      const app = await setup();
      const refused: string[] = [];
      app.ts.on('webhook.refused', (e) => void refused.push(e.reason));
      await submitted(app, photoRef);
      const ignore = coopIgnore('sunset', 'a');
      await deliver(app.ts, ignore);
      app.db.photos.get('ph_1')!.caption = 'cheap pills';
      await submitted(app, photoRef);
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      await sleep(2);
      await app.ts.report({ reporter: user('u_rep'), target: photoRef, policy: 'spam' });
      await app.ts.outbox.drain();
      expect((await deliver(app.ts, ignore)).body.outcome).toBe('dismissed an older version; resolved 0 report(s)');
      expect(await app.ts.status(photoRef)).toMatchObject({ state: 'held' });
      expect((await app.ts.reportsBy(user('u_rep')))[0]).toMatchObject({ status: 'submitted' });
      expect(refused).toHaveLength(1);
      // No new moderator decision was recorded: rules on the current version still act.
      expect((await deliver(app.ts, actionBody({ effect: 'remove', item: photo, rule: 'Scam' }))).body.outcome).toMatch(/^applied remove/);
    });

    it('a late Ignore for an older version lifts the holds and resolves the reports from before the edit', async () => {
      const app = await setup();
      await submitted(app, photoRef);
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      await app.ts.report({ reporter: user('u_rep'), target: photoRef, policy: 'spam' });
      await app.ts.outbox.drain();
      await sleep(2);
      app.db.photos.get('ph_1')!.caption = 'sunset, edited';
      await submitted(app, photoRef);
      expect((await deliver(app.ts, coopIgnore('sunset', 'a'))).body.outcome).toBe('dismissed an older version; resolved 1 report(s); lifted 1 hold(s)');
      expect((await app.ts.status(photoRef)).state).toBe('published');
    });
  });

  describe('dedupe and replay', () => {
    it('a second Ignore on an unchanged item (byte-identical body) resolves the second report too', async () => {
      const app = await setup();
      await app.ts.report({ reporter: user('u_rep'), target: postRef, policy: 'spam' });
      await app.ts.outbox.drain();
      expect((await deliver(app.ts, ignoreBody(post))).body.outcome).toBe('dismissed; resolved 1 report(s)');
      await app.ts.report({ reporter: user('u_rep2'), target: postRef, policy: 'spam' });
      await app.ts.outbox.drain();
      expect((await deliver(app.ts, ignoreBody(post))).body).toMatchObject({ outcome: 'dismissed; resolved 1 report(s)' });
      expect((await app.ts.reportsBy(user('u_rep2')))[0]).toMatchObject({ status: 'resolved', statusLabel: 'No violation found' });
    });

    it("a replayed rule body does not re-apply a decision reversed on appeal, even after the stored deliveries are pruned", async () => {
      const app = await setup();
      const refused: string[] = [];
      app.ts.on('webhook.refused', (e) => void refused.push(e.reason));
      const body = actionBody({ effect: 'remove', item: post, rule: 'Scam phrase' });
      await deliver(app.ts, body);
      await appealAccepted(app, post, 'remove');
      const notices = (await app.ts.inbox(user('u_author')).list()).length;
      // Lateness is what pruning does: the replayed delivery's earlier copies are gone.
      await app.ts.prune(Date.now() + 30 * 24 * 3600_000);
      expect(await app.ts.webhookEvents()).toEqual([]);
      expect((await deliver(app.ts, body)).body).toMatchObject({ outcome: 'ignored: this decision was reversed' });
      expect(refused).toEqual(['this decision was reversed']);
      expect(app.effectLog).toEqual(['remove post:p_1', 'restore post:p_1']);
      expect((await app.ts.status(postRef)).state).toBe('published');
      expect(await app.ts.inbox(user('u_author')).list()).toHaveLength(notices);
    });

    it('a moderator repeating a reversed decision on an unchanged item (a byte-identical body) is applied again', async () => {
      const app = await setup();
      const refused: string[] = [];
      app.ts.on('webhook.refused', (e) => void refused.push(e.reason));
      const body = actionBody({ effect: 'remove', item: post, moderator: true });
      await deliver(app.ts, body);
      await appealAccepted(app, post, 'remove');
      // A new report on the unchanged post; the same moderator removes it again.
      expect((await deliver(app.ts, body)).body.outcome).toBe('applied remove');
      expect((await app.ts.status(postRef)).state).toBe('removed');
      expect(app.effectLog).toEqual(['remove post:p_1', 'restore post:p_1', 'remove post:p_1']);
      // A retry of that delivery is still a duplicate.
      expect((await deliver(app.ts, body)).body).toMatchObject({ outcome: 'duplicate: already applied remove', duplicate: true });
      expect(refused).toEqual([]);
    });

    it('a replayed rule body does not re-apply a hold a dismiss lifted', async () => {
      const app = await setup();
      const hold = actionBody({ effect: 'hold', item: photo, rule: 'needs review' });
      await deliver(app.ts, hold);
      await deliver(app.ts, ignoreBody(photo));
      expect((await deliver(app.ts, hold)).body.outcome).toBe('ignored: this decision was reversed');
      expect((await app.ts.status({ entity: 'photo', id: 'ph_1' })).state).toBe('published');
    });

    it('an API-key action (no actorEmail, no rules) repeated on an unchanged item after a reversal is applied again', async () => {
      const app = await setup();
      // Coop's REST /actions with an API key: no actorEmail; rules [] like a strike threshold.
      const body = actionBody({ effect: 'remove', item: post });
      expect(JSON.parse(body)).toMatchObject({ rules: [] });
      expect(JSON.parse(body).actorEmail).toBeUndefined();
      await deliver(app.ts, body);
      await appealAccepted(app, post, 'remove');
      expect((await deliver(app.ts, body)).body.outcome).toBe('applied remove');
      expect((await app.ts.status(postRef)).state).toBe('removed');
    });

    it('refused bodies are reported through webhook.refused and the log', async () => {
      const warnings: string[] = [];
      const app = await setup({ log: { info() {}, warn: (m: string) => void warnings.push(m), error() {} } });
      const refused: unknown[] = [];
      app.ts.on('webhook.refused', (e) => void refused.push({ reason: e.reason, effect: e.event.effect, deliveryId: e.deliveryId }));
      await deliver(app.ts, actionBody({ effect: 'warn', item: post, moderator: true }));
      const rule = actionBody({ effect: 'remove', item: post, rule: 'Scam phrase' });
      await app.ts.handleWebhook({ rawBody: Buffer.from(rule), signature: signBody(rule), deliveryId: 'd-5' });
      expect(refused).toEqual([{ reason: 'moderator decision stands', effect: 'remove', deliveryId: 'd-5' }]);
      expect(warnings).toContainEqual(expect.stringContaining('refused action:remove post:p_1: moderator decision stands'));
    });

    it('the same body applies again once the item has a newer version', async () => {
      const app = await setup();
      const body = actionBody({ effect: 'remove', item: post, rule: 'Scam phrase' });
      await deliver(app.ts, body);
      await appealAccepted(app, post, 'remove');
      await submitted(app, postRef);
      expect((await deliver(app.ts, body)).body.outcome).toBe('applied remove');
    });

    it('Coop-Delivery-Id: a retry of a processed delivery is a duplicate; other deliveries of the same body are not', async () => {
      const app = await setup();
      await app.ts.report({ reporter: user('u_rep'), target: postRef, policy: 'spam' });
      await app.ts.outbox.drain();
      const body = ignoreBody(post);
      const send = (deliveryId: string) => app.ts.handleWebhook({ rawBody: Buffer.from(body), signature: signBody(body), deliveryId });
      expect((await send('d-1')).body).toMatchObject({ outcome: 'dismissed; resolved 1 report(s)', eventId: 'd-1' });
      expect((await send('d-1')).body).toMatchObject({ duplicate: true, eventId: 'd-1' });
      await app.ts.report({ reporter: user('u_rep2'), target: postRef, policy: 'spam' });
      await app.ts.outbox.drain();
      expect((await send('d-2')).body.outcome).toBe('dismissed; resolved 1 report(s)');
      expect((await app.ts.webhookEvents()).map((e) => e.deliveryId).sort()).toEqual(['d-1', 'd-2']);
    });

    it('Coop-Delivery-Id: a different body under a processed delivery id is processed, not answered as a duplicate', async () => {
      const warnings: string[] = [];
      const app = await setup({ log: { info() {}, warn: (m: string) => void warnings.push(m), error() {} } });
      const send = (body: string) => app.ts.handleWebhook({ rawBody: Buffer.from(body), signature: signBody(body), deliveryId: 'X' });
      expect((await send(actionBody({ effect: 'warn', item: post, moderator: true, reason: 'one' }))).body.outcome).toBe('applied warn');
      const res = await send(actionBody({ effect: 'remove', item: post, moderator: true, reason: 'two' }));
      expect(res.body).toMatchObject({ outcome: 'applied remove' });
      expect(res.body.duplicate).toBeUndefined();
      expect((await app.ts.status(postRef)).state).toBe('removed');
      expect(warnings).toContainEqual(expect.stringContaining('delivery id X was already used for a different body'));
    });

    it('concurrent copies of one body under different delivery ids are applied once', async () => {
      const app = await setup();
      const body = actionBody({ effect: 'ban', item: photo, moderator: true });
      const send = (deliveryId: string) => app.ts.handleWebhook({ rawBody: Buffer.from(body), signature: signBody(body), deliveryId });
      const results = await Promise.all([send('a'), send('b')]);
      expect(results.map((r) => r.body.outcome)).toEqual(['applied ban; banked in knownBad', 'duplicate: already applied ban']);
      expect(results[1]!.body.duplicate).toBe(true);
      expect(app.banked).toEqual(['knownBad:ph_1']);
      expect((await app.ts.status({ entity: 'photo', id: 'ph_1' })).enforcements).toHaveLength(1);
      expect(app.effectLog.filter((e) => e.startsWith('ban '))).toHaveLength(1);
    });

    it('Coop-Delivery-Id: a delivery that failed is processed again on retry', async () => {
      let fail = true;
      const log: string[] = [];
      const app = await setup({
        effects: effects(log, {
          warn: () => {
            if (fail) throw new Error('db locked');
            log.push('warn');
          },
        }),
      });
      const body = actionBody({ effect: 'warn', item: post, moderator: true });
      const send = () => app.ts.handleWebhook({ rawBody: Buffer.from(body), signature: signBody(body), deliveryId: 'd-9' });
      expect((await send()).status).toBe(500);
      fail = false;
      expect((await send()).body.outcome).toBe('applied warn');
      expect(log).toEqual(['warn']);
    });

    it('a concurrent copy of a delivery that fails is processed after it, and fails too', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let runs = 0;
      const app = await setup({
        effects: effects([], {
          warn: async () => {
            runs++;
            await gate;
            throw new Error('effect failed');
          },
        }),
      });
      const body = actionBody({ effect: 'warn', item: post, moderator: true });
      const first = deliver(app.ts, body);
      const second = deliver(app.ts, body);
      await sleep(5);
      // One copy at a time: the second waits for the first.
      expect(runs).toBe(1);
      release();
      expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([500, 500]);
      expect(runs).toBe(2);
    });
  });

  describe('targets, holds and banks', () => {
    it('a user-only action on content without a Coop creator acts on the item owner', async () => {
      const app = await setup();
      const res = await deliver(app.ts, actionBody({ effect: 'suspend', item: post, policies: [] }));
      expect(res.body.outcome).toBe('applied suspend');
      expect(app.effectLog).toEqual(['suspend user:u_author']);
      expect((await app.ts.enforcementsFor(user('u_author')))[0]).toMatchObject({ ref: 'user:u_author', effect: 'suspend' });
      expect((await app.ts.status(postRef)).state).toBe('published');
    });

    it('a user-only action on content with no known owner is not applied to the content', async () => {
      const app = await setup();
      app.db.posts.set('p_anon', { title: 't', body: 'b', author: undefined as never });
      const res = await deliver(app.ts, actionBody({ effect: 'suspend', item: { id: 'p_anon', typeId: 'T_post' }, policies: [] }));
      expect(res.body.outcome).toBe('ignored: suspend is for users, and neither Coop nor the item names one');
      expect(app.effectLog).toEqual([]);
      expect((await app.ts.status({ entity: 'post', id: 'p_anon' })).enforcements).toEqual([]);
    });

    it("a moderator's decision supersedes a rule's review hold", async () => {
      const app = await setup();
      const ref = { entity: 'photo', id: 'ph_1' };
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      await deliver(app.ts, actionBody({ effect: 'remove', item: photo, moderator: true }));
      expect((await app.ts.status(ref)).enforcements.map((e) => e.effect)).toEqual(['remove']);
      await appealAccepted(app, photo, 'remove');
      expect(await app.ts.status(ref)).toMatchObject({ state: 'published', enforcements: [] });
    });

    it('a retry after an effect failed reuses the banked content instead of banking it twice', async () => {
      let fail = true;
      const log: string[] = [];
      const app = await setup({
        effects: effects(log, {
          remove: () => {
            if (fail) {
              fail = false;
              throw new Error('db locked');
            }
            log.push('remove');
          },
        }),
      });
      const body = actionBody({ effect: 'ban', item: photo, moderator: true });
      expect((await deliver(app.ts, body)).status).toBe(500);
      expect((await deliver(app.ts, body)).body.outcome).toBe('applied ban; banked in knownBad');
      expect(app.banked).toEqual(['knownBad:ph_1']);
      await appealAccepted(app, photo, 'ban');
      expect(app.unbanked).toEqual(['knownBad:41']);
    });

    it('banked content from a failed attempt is not reused once a later copy succeeded and an appeal unbanked it', async () => {
      let fail = true;
      const app = await setup({
        effects: effects([], {
          remove: () => {
            if (fail) {
              fail = false;
              throw new Error('db locked');
            }
          },
        }),
      });
      const body = actionBody({ effect: 'ban', item: photo, moderator: true });
      expect((await deliver(app.ts, body)).status).toBe(500);
      expect((await deliver(app.ts, body)).body.outcome).toBe('applied ban; banked in knownBad');
      await appealAccepted(app, photo, 'ban');
      await submitted(app, { entity: 'photo', id: 'ph_1' });
      expect((await deliver(app.ts, body)).body.outcome).toBe('applied ban; banked in knownBad');
      expect(app.banked).toEqual(['knownBad:ph_1', 'knownBad:ph_1']);
      const active = await app.ts.storage.find('enforcements', { ref: 'photo:ph_1', reversedAt: null });
      expect(active.map((e) => e.banked)).toEqual([{ bank: 'knownBad', contentId: 42 }]);
    });

    it('Ignore lifts gate holds but not gate blocks', async () => {
      const app = await setup();
      const held = { entity: 'photo', id: 'ph_1' };
      app.db.photos.set('ph_2', { caption: 'x', owner: 'u_author', status: 'blocked' });
      const blocked = { entity: 'photo', id: 'ph_2' };
      await app.ts.recordEnforcement({ ref: held, effect: 'gate:hold', state: 'held', by: 'gate' });
      await app.ts.recordEnforcement({ ref: blocked, effect: 'gate:block', state: 'blocked', by: 'gate' });
      expect((await deliver(app.ts, ignoreBody(photo))).body.outcome).toBe('dismissed; resolved 0 report(s); lifted 1 hold(s)');
      expect((await deliver(app.ts, ignoreBody({ id: 'ph_2', typeId: 'T_photo' }))).body.outcome).toBe('dismissed; resolved 0 report(s)');
      expect((await app.ts.status(held)).state).toBe('published');
      expect((await app.ts.status(blocked)).state).toBe('blocked');
    });
  });

  describe('reports and appeals', () => {
    it('concurrent identical appeals and reports: one succeeds, the other is a duplicate', async () => {
      const app = await setup();
      await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
      const enf = (await app.ts.enforcementsFor(user('u_author')))[0]!;
      const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: TsError) => e.code);
      const appeals = await Promise.all([1, 2].map(() => code(app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'x' }))));
      expect(appeals.sort()).toEqual(['duplicate', 'ok']);
      const target = { entity: 'comment', id: 'c_2' };
      const reports = await Promise.all([1, 2].map(() => code(app.ts.report({ reporter: user('u_rep'), target, policy: 'spam' }))));
      expect(reports.sort()).toEqual(['duplicate', 'ok']);
      await app.ts.outbox.drain();
      expect(app.coop.calls.map((c) => c.kind).sort()).toEqual(['appeal', 'report']);
    });
  });

  describe('retention', () => {
    it('prunes old webhook deliveries and delivered outbox rows, and keeps the rest', async () => {
      const app = await setup();
      await deliver(app.ts, actionBody({ effect: 'warn', item: post, moderator: true }));
      await submitted(app, postRef);
      app.coop.failWith = new Error('down');
      await app.ts.submit({ entity: 'comment', id: 'c_1' });
      await app.ts.outbox.drain();
      expect(await app.ts.prune()).toEqual({ webhookEvents: 0, outbox: 0 });
      expect(await app.ts.prune(Date.now() + 8 * 24 * 3600_000)).toEqual({ webhookEvents: 1, outbox: 1 });
      expect(await app.ts.webhookEvents()).toEqual([]);
      expect(await app.ts.outbox.parked()).toHaveLength(1);
      expect(await app.ts.enforcementsFor(user('u_author'))).toHaveLength(1);
    });
  });
});

describe('construction', () => {
  it('requires canReport', async () => {
    await expect(makeApp({ overrides: { canReport: undefined as never } })).rejects.toThrow(ConfigError);
  });

  it('refuses the removed busyTimeoutMs and outbox.autoStart options', async () => {
    await expect(makeApp({ overrides: { busyTimeoutMs: 5000 } as never })).rejects.toThrow(/busyTimeoutMs is gone/);
    await expect(makeApp({ overrides: { outbox: { autoStart: false } } as never })).rejects.toThrow(/outbox.intervalMs: false/);
  });

  it('refuses a lease shorter than twice the Coop client timeout', async () => {
    await expect(makeApp({ overrides: { outbox: { leaseMs: 39_999 } } })).rejects.toThrow(ConfigError);
    expect(() => new Outbox({ storage: memoryStorage(), send: async () => ({}), leaseMs: 1000 })).toThrow(RangeError);
    await expect(makeApp({ overrides: { outbox: { leaseMs: 40_000 } } })).resolves.toBeTruthy();
  });

  it('refuses undo, then and gate release names with no effect handler', async () => {
    const log: string[] = [];
    const { restore: _restore, ...withoutRestore } = effects(log);
    await expect(makeApp({ overrides: { effects: withoutRestore } })).rejects.toThrow(/actions\.remove\.undo 'restore'/);
  });
});
