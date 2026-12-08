import { describe, expect, it } from 'vitest';

import { memoryStorage, sqliteStorage, type Storage, TsError } from '@tskit/core';

import { actionBody, config, coopError, deliver, makeApp } from './harness.js';

const storages: [string, () => Storage][] = [
  ['memory', () => memoryStorage()],
  ['sqlite', () => sqliteStorage(':memory:')],
];

describe.each(storages)('TrustSafety with %s storage', (_name, makeStorage) => {
  const setup = () => makeApp({ storage: makeStorage() });
  const user = (id: string) => ({ entity: 'user', id });
  const post = { id: 'p_1', typeId: 'T_post' };

  async function reportAndDeliver(app: ReturnType<typeof setup>, reporter: string, target = { entity: 'post', id: 'p_1' }, policy = 'spam') {
    const report = await app.ts.report({ reporter: user(reporter), target, policy, details: 'ads' });
    await app.ts.outbox.drain();
    return report;
  }

  describe('reports', () => {
    it('snapshots the target with thread context and delivers through the outbox', async () => {
      const app = setup();
      const report = await app.ts.report({ reporter: user('u_rep2'), target: { entity: 'comment', id: 'c_2' }, policy: 'harassment', details: ' rude ' });
      expect(report.status).toBe('pending');
      app.db.comments.get('c_2')!.body = 'edited after the report';
      await app.ts.outbox.drain();
      const sent = app.coop.calls.find((c) => c.kind === 'report')!.payload as Record<string, any>;
      expect(sent.reporter).toEqual({ kind: 'user', id: 'u_rep2', typeId: 'T_user' });
      expect(sent.reportedForReason).toEqual({ policyId: 'P_harassment', reason: 'rude' });
      expect(sent.reportedItem).toEqual({
        id: 'c_2',
        typeId: 'T_comment',
        data: { body: 'rude', author: { id: 'u_author', typeId: 'T_user' }, post: { id: 'p_1', typeId: 'T_post' } },
      });
      expect(sent.reportedItemThread.map((i: { id: string }) => i.id)).toEqual(['c_1', 'c_2']);
      expect(sent.reportedItemsInThread).toEqual([{ id: 'c_2', typeId: 'T_comment' }]);
      expect(sent.additionalItems.map((i: { id: string }) => i.id)).toEqual(['p_1']);
      expect(app.ts.reportsBy(user('u_rep2'))[0]).toMatchObject({ status: 'submitted', statusLabel: 'Under review', policyLabel: 'Bullying or harassment' });
    });

    it("sends a reported user's recent content as additional items", async () => {
      const app = setup();
      await reportAndDeliver(app, 'u_rep', { entity: 'user', id: 'u_author' });
      const sent = app.coop.calls.find((c) => c.kind === 'report')!.payload as Record<string, any>;
      expect(sent.reportedItem).toEqual({ id: 'u_author', typeId: 'T_user', data: { username: 'author' } });
      expect(sent.additionalItems.map((i: { id: string }) => i.id)).toEqual(['p_1']);
    });

    it('refuses self-reports, duplicates, unknown policies and missing targets', async () => {
      const app = setup();
      const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: TsError) => e.code);
      expect(await code(app.ts.report({ reporter: user('u_author'), target: { entity: 'post', id: 'p_1' }, policy: 'spam' }))).toBe('self_report');
      expect(await code(app.ts.report({ reporter: user('u_rep'), target: { entity: 'post', id: 'p_1' }, policy: 'nope' }))).toBe('invalid');
      expect(await code(app.ts.report({ reporter: user('u_rep'), target: { entity: 'post', id: 'missing' }, policy: 'spam' }))).toBe('not_found');
      await app.ts.report({ reporter: user('u_rep'), target: { entity: 'post', id: 'p_1' }, policy: 'spam' });
      expect(await code(app.ts.report({ reporter: user('u_rep'), target: { entity: 'post', id: 'p_1' }, policy: 'spam' }))).toBe('duplicate');
    });

    it('marks a report failed when Coop rejects it', async () => {
      const app = setup();
      app.coop.failWith = coopError(400);
      await reportAndDeliver(app, 'u_rep');
      expect(app.ts.reportsBy(user('u_rep'))[0]).toMatchObject({ status: 'failed', statusLabel: 'Could not be submitted' });
    });
  });

  describe('webhooks', () => {
    it('rejects unsigned and forged requests with 401 and applies nothing', async () => {
      const app = setup();
      const body = actionBody({ effect: 'remove', item: post, moderator: true });
      const rejected: string[] = [];
      app.ts.on('webhook.rejected', (e) => rejected.push(e.reason));
      expect((await deliver(app.ts, body, null)).status).toBe(401);
      expect((await deliver(app.ts, body, Buffer.from('nope').toString('base64'))).status).toBe(401);
      expect(app.effectLog).toEqual([]);
      expect(rejected).toEqual(['missing signature', 'invalid signature']);
    });

    it('moderator removal: effect, ledger, author notice, reporters resolved', async () => {
      const app = setup();
      await reportAndDeliver(app, 'u_rep');
      await reportAndDeliver(app, 'u_rep2', undefined, 'harassment');
      const res = await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true, creator: 'u_author', reason: 'ads' }));
      expect(res).toMatchObject({ status: 200, body: { ok: true, outcome: 'applied remove' } });
      expect(app.effectLog).toEqual(['remove post:p_1']);
      expect(app.db.posts.get('p_1')!.removed).toBe(true);
      expect(app.ts.status({ entity: 'post', id: 'p_1' }).state).toBe('removed');

      const [enf] = app.ts.enforcementsFor(user('u_author'));
      expect(enf).toMatchObject({ effect: 'remove', label: 'Remove content', policies: ['Spam'], reason: 'ads', by: 'moderator', canAppeal: true });
      expect(app.ts.inbox(user('u_author')).list()[0]).toMatchObject({
        kind: 'remove',
        message: 'A moderator removed your post "Cheap watches" for violating Spam. You can appeal this decision.',
        link: '/account',
      });
      for (const r of ['u_rep', 'u_rep2']) {
        expect(app.ts.inbox(user(r)).list()[0]!.message).toBe(
          'Thanks for your report. We reviewed the post "Cheap watches" and took action for violating Spam.',
        );
        expect(app.ts.reportsBy(user(r))[0]!.statusLabel).toBe('Action taken');
      }
    });

    it('dedupes a byte-identical redelivery but still answers 200', async () => {
      const app = setup();
      const body = actionBody({ effect: 'warn', item: post, moderator: true });
      expect((await deliver(app.ts, body)).body.outcome).toBe('applied warn');
      expect((await deliver(app.ts, body)).body).toMatchObject({ ok: true, duplicate: true });
      expect(app.effectLog).toEqual(['warn post:p_1']);
      expect(app.ts.inbox(user('u_author')).list()).toHaveLength(1);
      expect(app.ts.webhookEvents()).toHaveLength(1);
    });

    it('dedupes concurrent identical deliveries', async () => {
      const app = setup();
      const body = actionBody({ effect: 'warn', item: post, moderator: true });
      const results = await Promise.all([deliver(app.ts, body), deliver(app.ts, body)]);
      expect(results.map((r) => Boolean(r.body.duplicate)).sort()).toEqual([false, true]);
      expect(app.effectLog).toEqual(['warn post:p_1']);
    });

    it('a different decision on an already-removed item is idempotent: no second notice', async () => {
      const app = setup();
      await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true, reason: 'a' }));
      const second = await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true, reason: 'b' }));
      expect(second.body.outcome).toBe('already applied remove');
      expect(app.ts.inbox(user('u_author')).list()).toHaveLength(1);
      expect(app.ts.enforcementsFor(user('u_author'))).toHaveLength(1);
    });

    it('ordering guard: a rule never overrides a moderator decision', async () => {
      const app = setup();
      const photo = { id: 'ph_1', typeId: 'T_photo' };
      await deliver(app.ts, actionBody({ effect: 'approve', item: photo, moderator: true }));
      const late = await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'Caption terms' }));
      expect(late.body.outcome).toBe('ignored: moderator decision stands');
      expect(app.effectLog).toEqual(['approve photo:ph_1']);
      expect(app.ts.status({ entity: 'photo', id: 'ph_1' }).state).toBe('published');
    });

    it('rules act when no moderator has decided; automated wording in the notice', async () => {
      const app = setup();
      await deliver(app.ts, actionBody({ effect: 'remove', item: post, rule: 'Scam phrase' }));
      expect(app.ts.inbox(user('u_author')).list()[0]!.message).toMatch(/^Our automated filters removed your post "Cheap watches"/);
      expect(app.ts.enforcementsFor(user('u_author'))[0]!.by).toBe('rule');
    });

    it('strike-threshold actions on content act on the creator when the action is for users', async () => {
      const app = setup();
      const res = await deliver(app.ts, actionBody({ effect: 'suspend', item: { id: 'ph_1', typeId: 'T_photo' }, creator: 'u_author', policies: [] }));
      expect(res.body.outcome).toBe('applied suspend');
      expect(app.effectLog).toEqual(['suspend user:u_author']);
      expect(app.ts.isActive(user('u_author'))).toBe(false);
      expect(app.ts.enforcementsFor(user('u_author'))[0]).toMatchObject({ by: 'strikes', ref: 'user:u_author' });
      expect(app.ts.inbox(user('u_author')).list()[0]!.message).toBe(
        'Your account was suspended for violating our community guidelines. You can appeal this decision.',
      );
    });

    it('warn on a comment notifies its author (from the payload creator) and allows repeats', async () => {
      const app = setup();
      const comment = { id: 'c_2', typeId: 'T_comment' };
      await deliver(app.ts, actionBody({ effect: 'warn', item: comment, moderator: true, creator: 'u_author', reason: 'one' }));
      await deliver(app.ts, actionBody({ effect: 'warn', item: comment, moderator: true, creator: 'u_author', reason: 'two' }));
      expect(app.ts.inbox(user('u_author')).list().map((n) => n.message)).toEqual([
        'A moderator took action on your comment for violating Spam.',
        'A moderator took action on your comment for violating Spam.',
      ]);
      expect(app.ts.enforcementsFor(user('u_author')).every((e) => !e.canAppeal)).toBe(true);
    });

    it('bank actions add the media to the bank, then run the chained effect', async () => {
      const app = setup();
      const res = await deliver(app.ts, actionBody({ effect: 'ban', item: { id: 'ph_1', typeId: 'T_photo' }, moderator: true }));
      expect(res.body.outcome).toBe('applied ban; banked in knownBad');
      expect(app.banked).toEqual(['knownBad:ph_1']);
      expect(app.effectLog).toEqual(['ban photo:ph_1', 'remove photo:ph_1']);
      expect(app.ts.status({ entity: 'photo', id: 'ph_1' }).state).toBe('removed');
    });

    it('an accepted appeal takes banked media out of the bank again', async () => {
      const app = setup();
      const photo = { id: 'ph_1', typeId: 'T_photo' };
      await deliver(app.ts, actionBody({ effect: 'ban', item: photo, moderator: true }));
      // A second ban decision on the same item doesn't bank it twice.
      await deliver(app.ts, actionBody({ effect: 'ban', item: photo, moderator: true, reason: 'again' }));
      expect(app.banked).toEqual(['knownBad:ph_1']);
      const enf = app.ts.enforcementsFor(user('u_author'))[0]!;
      const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'my own photo' });
      await app.ts.outbox.drain();
      const body = JSON.stringify({ appealDecision: 'ACCEPT', appealId: appeal.id, item: photo, custom: {} });
      expect((await deliver(app.ts, body)).body.outcome).toBe('appeal accepted; reversed; removed from knownBad');
      expect(app.unbanked).toEqual(['knownBad:41']);
      expect(app.effectLog.at(-1)).toBe('restore photo:ph_1');
    });

    it('a rejected appeal leaves banked media in the bank', async () => {
      const app = setup();
      const photo = { id: 'ph_1', typeId: 'T_photo' };
      await deliver(app.ts, actionBody({ effect: 'ban', item: photo, moderator: true }));
      const enf = app.ts.enforcementsFor(user('u_author'))[0]!;
      const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'x' });
      await app.ts.outbox.drain();
      await deliver(app.ts, JSON.stringify({ appealDecision: 'REJECT', appealId: appeal.id, item: photo, custom: {} }));
      expect(app.unbanked).toEqual([]);
    });

    it('a decision on an item its owner deleted is recorded by default', async () => {
      const app = setup();
      app.db.posts.get('p_1')!.deleted = true;
      const res = await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
      expect(res.body.outcome).toBe('applied remove');
      expect(app.ts.inbox(user('u_author')).list()[0]!.kind).toBe('remove');
    });

    it("whenDeleted: 'ignore' drops decisions on items their owner deleted", async () => {
      const entities = { ...config.entities, post: { ...config.entities.post, whenDeleted: 'ignore' as const } };
      const app = makeApp({ storage: makeStorage(), overrides: { config: { ...config, entities } } });
      app.db.posts.get('p_1')!.deleted = true;
      const res = await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
      expect(res.body.outcome).toBe('ignored: deleted by its owner');
      expect(app.effectLog).toEqual([]);
      expect(app.ts.inbox(user('u_author')).list()).toEqual([]);
      expect(app.ts.enforcementsFor(user('u_author'))).toEqual([]);
    });

    it("target: 'creator' applies a content-job action to the item's creator", async () => {
      const app = setup();
      const photo = { id: 'ph_1', typeId: 'T_photo' };
      const res = await deliver(app.ts, actionBody({ effect: 'suspendUploader', item: photo, moderator: true, creator: 'u_author' }));
      expect(res.body.outcome).toBe('applied suspendUploader');
      expect(app.ts.isActive(user('u_author'))).toBe(false);
      expect(app.ts.status({ entity: 'photo', id: 'ph_1' }).state).toBe('published');
      expect(app.ts.enforcementsFor(user('u_author'))[0]).toMatchObject({ ref: 'user:u_author', effect: 'suspendUploader' });
      // Without `creator` in the payload, the owner comes from the item's creatorId role.
      const other = setup();
      await deliver(other.ts, actionBody({ effect: 'suspendUploader', item: photo, moderator: true, reason: 'no creator' }));
      expect(other.ts.isActive(user('u_author'))).toBe(false);
      // Applied to the user item itself (strike threshold), it acts on that user.
      const third = setup();
      await deliver(third.ts, actionBody({ effect: 'suspendUploader', item: { id: 'u_rep', typeId: 'T_user' } }));
      expect(third.ts.isActive(user('u_rep'))).toBe(false);
    });

    it('a rule hit on an item the gate already acted on is recorded, but the owner hears only from the gate', async () => {
      const app = setup();
      const ref = { entity: 'photo', id: 'ph_1' };
      const gate = await app.ts.recordEnforcement({ ref, effect: 'gate:block', state: 'blocked', by: 'gate', notice: app.ts.messages.gateBlock });
      expect(gate.subject).toBe('u_author');
      expect(app.ts.inbox(user('u_author')).list().map((n) => [n.kind, n.ref, n.message])).toEqual([
        ['gate:block', 'photo:ph_1', 'We did not publish your photo: it matches content that is not allowed.'],
      ]);
      const res = await deliver(app.ts, actionBody({ effect: 'remove', item: { id: 'ph_1', typeId: 'T_photo' }, rule: 'Known-bad image' }));
      expect(res.body.outcome).toBe('applied remove; owner already notified by the gate');
      expect(app.ts.inbox(user('u_author')).list()).toHaveLength(1);
      // The rule's decision is what the owner can appeal.
      const appealable = app.ts.enforcementsFor(user('u_author')).filter((e) => e.canAppeal);
      expect(appealable.map((e) => e.effect)).toEqual(['remove']);
      expect(app.ts.enforcementsFor(user('u_author')).find((e) => e.effect === 'gate:block')!.label).toBe('Blocked on upload');
      // A moderator's decision is news to the owner.
      await deliver(app.ts, actionBody({ effect: 'ban', item: { id: 'ph_1', typeId: 'T_photo' }, moderator: true }));
      expect(app.ts.inbox(user('u_author')).list()[0]!.kind).toBe('ban');
    });

    it('an accepted appeal also lifts what the gate did', async () => {
      const app = setup();
      const ref = { entity: 'photo', id: 'ph_1' };
      await app.ts.recordEnforcement({ ref, effect: 'gate:block', state: 'blocked', by: 'gate' });
      await deliver(app.ts, actionBody({ effect: 'remove', item: { id: 'ph_1', typeId: 'T_photo' }, rule: 'Known-bad image' }));
      expect(app.ts.status(ref).state).toBe('removed');
      const enf = app.ts.enforcementsFor(user('u_author')).find((e) => e.effect === 'remove')!;
      const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'false match' });
      await app.ts.outbox.drain();
      await deliver(app.ts, JSON.stringify({ appealDecision: 'ACCEPT', appealId: appeal.id, item: { id: 'ph_1', typeId: 'T_photo' }, custom: {} }));
      expect(app.ts.status(ref)).toMatchObject({ state: 'published', enforcements: [] });
    });

    it('dismiss resolves reports as no violation and lifts review holds', async () => {
      const app = setup();
      await reportAndDeliver(app, 'u_rep', { entity: 'photo', id: 'ph_1' });
      await deliver(app.ts, actionBody({ effect: 'hold', item: { id: 'ph_1', typeId: 'T_photo' }, rule: 'needs review' }));
      expect(app.ts.status({ entity: 'photo', id: 'ph_1' }).state).toBe('held');
      const res = await deliver(app.ts, JSON.stringify({ id: 'ph_1', typeId: 'T_photo', data: {} }));
      expect(res.body.outcome).toBe('dismissed; resolved 1 report(s); lifted 1 hold(s)');
      expect(app.effectLog).toEqual(['hold photo:ph_1', 'approve photo:ph_1']);
      expect(app.ts.status({ entity: 'photo', id: 'ph_1' }).state).toBe('published');
      expect(app.ts.reportsBy(user('u_rep'))[0]!.statusLabel).toBe('No violation found');
      expect(app.ts.inbox(user('u_rep')).list()[0]!.message).toBe(
        'Thanks for your report. We reviewed a photo and found it does not violate our guidelines.',
      );
      // The owner learns their held photo is visible again.
      expect(app.ts.inbox(user('u_author')).list().map((n) => [n.kind, n.message])).toEqual([['released', 'We reviewed your photo and it is now visible.']]);
      // A dismiss is a moderator decision: later rule hits on the same item are ignored.
      const late = await deliver(app.ts, actionBody({ effect: 'hold', item: { id: 'ph_1', typeId: 'T_photo' }, rule: 'needs review again' }));
      expect(late.body.outcome).toBe('ignored: moderator decision stands');
    });

    it('an action that is the undo of an active enforcement supersedes it', async () => {
      const app = setup();
      const photo = { id: 'ph_1', typeId: 'T_photo' };
      await deliver(app.ts, actionBody({ effect: 'hold', item: photo, rule: 'r' }));
      await deliver(app.ts, actionBody({ effect: 'approve', item: photo, moderator: true }));
      expect(app.ts.status({ entity: 'photo', id: 'ph_1' }).state).toBe('published');
    });

    it('answers 200 for items that are not ours or no longer exist', async () => {
      const app = setup();
      expect((await deliver(app.ts, actionBody({ effect: 'remove', item: { id: 'x', typeId: 'T_other' }, moderator: true }))).body.outcome).toBe(
        'ignored: not an item of this app',
      );
      expect((await deliver(app.ts, actionBody({ effect: 'remove', item: { id: 'gone', typeId: 'T_post' }, moderator: true }))).body.outcome).toBe(
        'ignored: unknown item',
      );
    });

    it('answers 500 when an effect throws, and applies the retry', async () => {
      const app = setup();
      let fail = true;
      const original = app.db.posts.get('p_1')!;
      app.db.posts.get = ((id: string) => {
        if (fail && id === 'p_1') {
          fail = false;
          throw new Error('db locked');
        }
        return id === 'p_1' ? original : undefined;
      }) as typeof app.db.posts.get;
      const body = actionBody({ effect: 'remove', item: post, moderator: true });
      expect((await deliver(app.ts, body)).status).toBe(500);
      expect((await deliver(app.ts, body)).body.outcome).toBe('applied remove');
    });
  });

  describe('appeals', () => {
    async function removed(app: ReturnType<typeof setup>) {
      await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true, creator: 'u_author' }));
      return app.ts.enforcementsFor(user('u_author'))[0]!;
    }

    it('builds the Coop appeal from the ledger', async () => {
      const app = setup();
      const enf = await removed(app);
      const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'I make these myself' });
      await app.ts.outbox.drain();
      expect(app.coop.calls.find((c) => c.kind === 'appeal')!.payload).toMatchObject({
        appealId: appeal.id,
        appealedBy: { id: 'u_author', typeId: 'T_user' },
        actionedItem: { id: 'p_1', typeId: 'T_post' },
        actionsTaken: ['A_remove'],
        appealReason: 'I make these myself',
        violatingPolicies: [{ id: 'P_spam' }],
      });
      expect(app.ts.enforcement(enf.id)).toMatchObject({ appeal: { status: 'submitted' }, canAppeal: false });
    });

    it('only the subject may appeal, once, and only appealable decisions', async () => {
      const app = setup();
      const enf = await removed(app);
      const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: TsError) => e.code);
      expect(await code(app.ts.appeal({ user: user('u_rep'), enforcementId: enf.id, reason: 'x' }))).toBe('not_found');
      expect(await code(app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: ' ' }))).toBe('invalid');
      expect(await code(app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'x' }))).toBe('ok');
      expect(await code(app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'x' }))).toBe('duplicate');
      await deliver(app.ts, actionBody({ effect: 'warn', item: post, moderator: true, creator: 'u_author' }));
      const warning = app.ts.enforcementsFor(user('u_author')).find((e) => e.effect === 'warn')!;
      expect(await code(app.ts.appeal({ user: user('u_author'), enforcementId: warning.id, reason: 'x' }))).toBe('not_appealable');
    });

    it('accept runs the undo effect, reverses the ledger entry and notifies', async () => {
      const app = setup();
      const enf = await removed(app);
      const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'hobby' });
      await app.ts.outbox.drain();
      const decided: string[] = [];
      app.ts.on('appeal.decided', (e) => decided.push(e.appeal.status));
      const body = JSON.stringify({ appealDecision: 'ACCEPT', appealId: appeal.id, appealedBy: { id: 'u_author', typeId: 'T_user' }, custom: {}, item: post });
      expect((await deliver(app.ts, body)).body.outcome).toBe('appeal accepted; reversed');
      expect(app.effectLog).toEqual(['remove post:p_1', 'restore post:p_1']);
      expect(app.db.posts.get('p_1')!.removed).toBe(false);
      expect(app.ts.status({ entity: 'post', id: 'p_1' }).state).toBe('published');
      expect(app.ts.enforcement(enf.id)).toMatchObject({ appeal: { status: 'accepted' } });
      expect(app.ts.enforcement(enf.id)!.reversedAt).not.toBeNull();
      expect(app.ts.inbox(user('u_author')).list()[0]!.message).toBe(
        'Your appeal was accepted and your post "Cheap watches" has been restored.',
      );
      expect(decided).toEqual(['accepted']);
      // Same decision delivered again later (outside the dedupe window) is a no-op.
      app.ts.storage.transaction(() => {
        for (const e of app.ts.webhookEvents()) app.ts.storage.update('tskit_webhook_events', e.id, { receivedAt: 0 });
      });
      expect((await deliver(app.ts, body)).body.outcome).toBe('already accepted');
      expect(app.effectLog).toHaveLength(2);
    });

    it('reject leaves the decision in place', async () => {
      const app = setup();
      await deliver(app.ts, actionBody({ effect: 'suspend', item: { id: 'u_author', typeId: 'T_user' }, moderator: true }));
      const enf = app.ts.enforcementsFor(user('u_author'))[0]!;
      const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'sorry' });
      const body = JSON.stringify({ appealDecision: 'REJECT', appealId: appeal.id, item: { id: 'u_author', typeId: 'T_user' } });
      expect((await deliver(app.ts, body)).body.outcome).toBe('appeal rejected');
      expect(app.ts.isActive(user('u_author'))).toBe(false);
      expect(app.effectLog).toEqual(['suspend user:u_author']);
      expect(app.ts.inbox(user('u_author')).list()[0]!.message).toBe(
        'Your appeal was reviewed and the original decision on your account stands.',
      );
    });
  });

  describe('submit', () => {
    it('maps entity data to a Coop item and keeps per-item order', async () => {
      const app = setup();
      await app.ts.submit({ entity: 'post', id: 'p_1' });
      app.db.posts.get('p_1')!.title = 'Edited';
      await app.ts.submit({ entity: 'post', id: 'p_1' });
      await app.ts.outbox.drain();
      const titles = app.coop.calls.map((c) => (c.payload as { items: { data: { title: string } }[] }).items[0]!.data.title);
      expect(titles).toEqual(['Cheap watches', 'Edited']);
    });
  });
});

describe('sqlite storage', () => {
  it('adds columns missing from tables an older version created', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE tskit_enforcements ("id" TEXT PRIMARY KEY, "ref" TEXT, "effect" TEXT)');
    db.exec(`INSERT INTO tskit_enforcements (id, ref, effect) VALUES ('enf_old', 'post:p_1', 'remove')`);
    const storage = sqliteStorage(db);
    expect(storage.get('tskit_enforcements', 'enf_old')).toMatchObject({ ref: 'post:p_1', banked: null });
    storage.update('tskit_enforcements', 'enf_old', { banked: { bank: 'knownBad', contentId: 3 } });
    expect(storage.get('tskit_enforcements', 'enf_old')!.banked).toEqual({ bank: 'knownBad', contentId: 3 });
  });

  it('rolls back library writes with the surrounding transaction', () => {
    const storage = sqliteStorage(':memory:');
    expect(() =>
      storage.transaction(() => {
        storage.insert('tskit_reports', {
          id: 'r1', reporter: 'u', target: 'post:1', policy: 'spam', details: '', status: 'pending',
          coopReportId: null, resolution: null, createdAt: 'now', resolvedAt: null,
        });
        throw new Error('app write failed');
      }),
    ).toThrow('app write failed');
    expect(storage.get('tskit_reports', 'r1')).toBeUndefined();
  });

  it('submit() inside an app transaction commits or rolls back with it, and sends only after commit', async () => {
    const storage = sqliteStorage(':memory:');
    const app = makeApp({ storage });
    const tx = (fn: () => void) => {
      storage.db.exec('BEGIN IMMEDIATE');
      try {
        fn();
        storage.db.exec('COMMIT');
      } catch (e) {
        storage.db.exec('ROLLBACK');
        throw e;
      }
    };
    expect(() =>
      tx(() => {
        void app.ts.submit({ entity: 'post', id: 'p_1' });
        throw new Error('app write failed');
      }),
    ).toThrow('app write failed');
    tx(() => {
      void app.ts.submit({ entity: 'comment', id: 'c_1' });
      expect(app.coop.calls).toHaveLength(0);
    });
    await app.ts.outbox.drain();
    expect(app.coop.calls.map((c) => (c.payload as { items: { id: string }[] }).items[0]!.id)).toEqual(['c_1']);
  });

  it('joins a transaction the app already opened on the same connection', () => {
    const storage = sqliteStorage(':memory:');
    storage.db.exec('BEGIN');
    storage.transaction(() => storage.insert('tskit_appeals', { id: 'a1', enforcementId: 'e', user: 'u', reason: 'r', status: 'pending', createdAt: 'now', decidedAt: null }));
    storage.db.exec('ROLLBACK');
    expect(storage.get('tskit_appeals', 'a1')).toBeUndefined();
  });
});
