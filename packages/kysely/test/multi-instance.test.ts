// Two TrustSafety instances on one Postgres database (`pnpm test:pg`). Interleavings are forced
// with barriers through `testHooks`; no random latency.
import { spawn } from 'node:child_process';

import { bodyHash, type DeliveryTable, type EffectHandler, fnv1a32, LOCK_KINDS, type TrustSafetyOptions } from '@tskit/core';
import { kyselyStorage } from '@tskit/kysely';
import { describe, expect, it } from 'vitest';

import { actionBody, type App, Clock, deliver, makeApp, signBody } from '../../core/test/harness.js';
import { freshSchema, PG_URL, pgDb, pgUrl } from './storages.js';

const post = { id: 'p_1', typeId: 'T_post' };
const postRef = { entity: 'post', id: 'p_1' };
const photo = { id: 'ph_1', typeId: 'T_photo' };
const user = (id: string) => ({ entity: 'user', id });
const author = { id: 'u_author', typeId: 'T_user' };
const photoIgnore = JSON.stringify({ ...photo, data: { caption: 'sunset', owner: author, image: { url: 'http://app.test/media/ph_1.png', hashes: {}, matchedBanks: [] } } });
// Another Ignore of the same version (a second moderator's): copies of one body are serialized, so the race needs two bodies.
const photoIgnore2 = JSON.stringify({ ...photo, data: { caption: 'sunset', owner: author, image: { url: 'http://app.test/media/ph_1.png', hashes: {}, matchedBanks: [] } }, policies: [] });
const appealBody = (appealId: string, item: { id: string; typeId: string }) =>
  JSON.stringify({ appealId, appealDecision: 'ACCEPT', item, appealedBy: { id: 'u_author', typeId: 'T_user' } });

function barrier() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const arrived = new Promise<void>((r) => (reached = r));
  /** For a test hook: signals arrival, then waits until opened. */
  const wait = async () => {
    reached();
    await opened;
  };
  return { wait, open, arrived };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const EFFECTS = ['remove', 'restore', 'suspend', 'unsuspend', 'warn', 'hold', 'approve', 'ban'];
function effects(log: string[], wrap: Record<string, EffectHandler> = {}): Record<string, EffectHandler> {
  return Object.fromEntries(EFFECTS.map((n) => [n, wrap[n] ?? ((c) => void log.push(`${n} ${c.ref.entity}:${c.ref.id}`))]));
}

/** Two instances (A, B) on one fresh schema, each with its own pool. */
async function pair(a: Partial<TrustSafetyOptions<unknown>> = {}, b: Partial<TrustSafetyOptions<unknown>> = a, poolMax = 10) {
  const schema = freshSchema();
  const dbA = await pgDb([], poolMax);
  const dbB = await pgDb([], poolMax);
  const storageA = kyselyStorage(dbA, { schema });
  await storageA.migrate();
  const A = await makeApp({ storage: storageA, overrides: a });
  // One HMA bank behind both instances: content each adds gets an id of its own.
  const B = await makeApp({ storage: kyselyStorage(dbB, { schema }), overrides: b, bankIdBase: 1000 });
  return { A, B, storage: storageA };
}

describe.runIf(PG_URL)('multiple instances on Postgres', () => {
  describe('claims', () => {
    /** Makes one row of `table` due, through A. */
    async function due(app: App, table: DeliveryTable): Promise<void> {
      if (table === 'items') await app.ts.enqueueSync(postRef);
      if (table === 'reports') await app.ts.report({ reporter: user('u_rep'), target: postRef, policy: 'spam' });
      if (table === 'appeals') {
        await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
        const [enf] = await app.ts.enforcementsFor(user('u_author'));
        await app.ts.appeal({ user: user('u_author'), enforcementId: enf!.id, reason: 'please' });
      }
    }
    const kinds = { items: 'item', reports: 'report', appeals: 'appeal' } as const;

    it.each(['items', 'reports', 'appeals'] as const)('two instances polling one due %s row send it once (barrier between pick and claim)', async (table) => {
      const picked = barrier();
      let first = true;
      // One delivery clock for both: a row A makes due at its "now" must be due for B too.
      const clock = new Clock();
      const { A, B } = await pair(
        { testHooks: { now: clock.now, afterPick: (t) => (t === table && first ? ((first = false), picked.wait()) : undefined) } },
        { testHooks: { now: clock.now } },
      );
      await due(A, table);
      const a = A.ts.deliver();
      await picked.arrived;
      // B picks the same row and claims it while A sits between its pick and its claim.
      const b = await B.ts.deliver();
      picked.open();
      const counted = await a;
      const sends = [...A.coop.calls, ...B.coop.calls].filter((c) => c.kind === kinds[table]);
      expect(sends).toHaveLength(1);
      expect(b[table]).toBe(1);
      expect(counted[table]).toBe(0);
    });

    it('200 due items across two instances are each sent once', async () => {
      const { A, B, storage } = await pair({ delivery: { intervalMs: false, concurrency: 8 } });
      for (let i = 0; i < 200; i++) {
        A.db.posts.set(`p${i}`, { title: `t${i}`, body: 'b', author: 'u_author' });
        B.db.posts.set(`p${i}`, { title: `t${i}`, body: 'b', author: 'u_author' });
        await A.ts.enqueueSync({ entity: 'post', id: `p${i}` });
      }
      await Promise.all([A.ts.deliver(), B.ts.deliver(), A.ts.deliver(), B.ts.deliver()]);
      const sent = [...A.coop.calls, ...B.coop.calls].map((c) => (c.payload as { items: { id: string }[] }).items[0]!.id);
      expect(sent).toHaveLength(200);
      expect(new Set(sent).size).toBe(200);
      expect(await storage.count('items', { claimedUntil: { notNull: true } })).toBe(0);
    });

    it('an expired claim is sent again by the other instance; the late finisher does not clear the new claim', async () => {
      let now = 1_000_000;
      const clock = () => now;
      const aSend = barrier();
      const bSend = barrier();
      const warnings: string[] = [];
      const { A, B, storage } = await pair(
        { testHooks: { now: clock, beforeItemSend: () => aSend.wait() }, log: { info() {}, warn: (m: string) => void warnings.push(m), error() {} } },
        { testHooks: { now: clock, beforeItemSend: () => bSend.wait() } },
      );
      await A.ts.enqueueSync(postRef);
      const a = A.ts.deliver();
      await aSend.arrived;
      // A hangs before its send until its claim has expired; B takes the row over.
      now += 120_000;
      const b = B.ts.deliver();
      await bSend.arrived;
      aSend.open();
      await a;
      expect(warnings).toContainEqual(expect.stringContaining('claim lost'));
      expect(await storage.get('items', 'post:p_1')).toMatchObject({ claimedUntil: now + 60_000, attempts: 2 });
      bSend.open();
      await b;
      expect(A.coop.calls.length + B.coop.calls.length).toBe(2);
      expect(await storage.get('items', 'post:p_1')).toMatchObject({ claimedUntil: null, attempts: 0 });
    });

    it("an enqueue in the app's transaction during a send: no second sync in flight, and the item is sent again after", async () => {
      const sending = barrier();
      let hold = true;
      const { A, B, storage } = await pair({ testHooks: { beforeItemSend: () => (hold ? ((hold = false), sending.wait()) : undefined) } }, {});
      const titles: string[] = [];
      for (const app of [A, B]) app.coop.submitItems = async (items: unknown) => (titles.push((items as { data: { title: string } }[])[0]!.data.title), {});
      await A.ts.enqueueSync(postRef);
      const a = A.ts.deliver();
      await sending.arrived;
      A.db.posts.get('p_1')!.title = 'edited';
      B.db.posts.get('p_1')!.title = 'edited';
      const db = await pgDb();
      await db.transaction().execute((tx) => B.ts.enqueueSync(postRef, { tx }));
      // Pending again, but claimed by A: B finds nothing to claim.
      expect(await B.ts.deliver()).toEqual({ items: 0, reports: 0, appeals: 0 });
      sending.open();
      // A's own deliver picks the row up again once its finish clears the claim.
      expect((await a).items).toBe(2);
      expect(titles).toEqual(['Cheap watches', 'edited']);
      expect(await storage.get('items', 'post:p_1')).toMatchObject({ queuedGen: 2, doneGen: 2, claimedUntil: null });
    });

    it("syncItem's writes wait for the app transaction that holds the item's row", async () => {
      const { A, B } = await pair();
      await A.ts.syncItem(postRef);
      const db = await pgDb();
      const committed = barrier();
      let synced = false;
      const app = db.transaction().execute(async (tx) => {
        await A.ts.enqueueSync(postRef, { tx });
        await committed.wait();
      });
      await committed.arrived;
      const sync = B.ts.syncItem(postRef).then(() => (synced = true));
      await tick(100);
      expect(synced).toBe(false);
      committed.open();
      await Promise.all([app, sync]);
      expect(await B.ts.syncStatus(postRef)).toMatchObject({ pending: true });
    });
  });

  describe('copies of one body', () => {
    it('the same body on both instances: the second is processed after the first and answers duplicate', async () => {
      const held = barrier();
      const { A, B } = await pair({ testHooks: { afterEffects: () => held.wait() } }, {});
      const body = actionBody({ effect: 'warn', item: post, moderator: true });
      const first = deliver(A.ts, body);
      await held.arrived;
      const second = deliver(B.ts, body);
      await tick(50);
      held.open();
      const [a, b] = await Promise.all([first, second]);
      expect(a.body.outcome).toBe('applied warn');
      expect(b.body).toMatchObject({ duplicate: true, outcome: 'duplicate: already applied warn' });
      expect([...A.effectLog, ...B.effectLog]).toEqual(['warn post:p_1']);
    });

    it('the first copy fails after banking: the second reuses the banked content', async () => {
      const log: string[] = [];
      let fail = true;
      const { A, B } = await pair(
        {
          effects: effects(log, {
            ban: () => {
              if (fail) {
                fail = false;
                throw new Error('effect failed');
              }
            },
          }),
        },
        {},
      );
      const body = actionBody({ effect: 'ban', item: photo, moderator: true });
      expect((await deliver(A.ts, body)).status).toBe(500);
      expect((await deliver(B.ts, body)).body.outcome).toBe('applied ban; banked in knownBad');
      expect([...A.banked, ...B.banked]).toEqual(['knownBad:ph_1']);
    });

    it('addToBank resolving after the dispatch deadline: its id lands on the committed row and the retry reuses it', async () => {
      const late = barrier();
      const { A, storage } = await pair({
        webhooks: { dispatchMs: 100 },
        media: () => ({
          addToBank: async () => {
            await late.wait();
            return { id: 77 };
          },
          removeFromBank: async () => {},
        }),
      });
      const body = actionBody({ effect: 'ban', item: photo, moderator: true });
      expect((await deliver(A.ts, body)).status).toBe(500);
      late.open();
      await tick(100);
      const [row] = await storage.find('webhook_events', {});
      expect(row!.banked).toEqual({ bank: 'knownBad', contentId: 77 });
      const retry = await deliver(A.ts, body);
      expect(retry.body.outcome).toBe('applied ban; banked in knownBad');
    });

    it('a different delivery id goes through the ledger', async () => {
      const { A, B } = await pair();
      const body = actionBody({ effect: 'warn', item: post, moderator: true });
      const send = (app: App, deliveryId: string) => app.ts.handleWebhook({ rawBody: Buffer.from(body), signature: signBody(body), deliveryId });
      const results = await Promise.all([send(A, 'd-1'), send(B, 'd-2')]);
      expect(results.map((r) => r.body.outcome).sort()).toEqual(['applied warn', 'duplicate: already applied warn']);
    });

    it('a holder killed mid-dispatch: the waiter processes the copy', async () => {
      const { A } = await pair({ webhooks: { waitMs: 10_000 } });
      const body = actionBody({ effect: 'warn', item: post, moderator: true });
      const hash = bodyHash(Buffer.from(body));
      // The child takes the copy's `wh:` lock, as a dispatching instance does, and is killed.
      const url = await pgUrl();
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import pg from 'pg'; const c = new pg.Client(process.env.URL); await c.connect(); await c.query('BEGIN');
           await c.query('SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [Number(process.env.NS), Number(process.env.KEY)]);
           console.log('holding'); setInterval(() => {}, 1000);`,
        ],
        { cwd: new URL('../../..', import.meta.url), env: { ...process.env, URL: url, NS: String(0x74736b00 + LOCK_KINDS.indexOf('wh')), KEY: String(fnv1a32(hash)) }, stdio: ['ignore', 'pipe', 'inherit'] },
      );
      await new Promise<void>((resolve) => child.stdout!.on('data', (d: Buffer) => d.toString().includes('holding') && resolve()));
      const waiting = deliver(A.ts, body);
      await tick(100);
      child.kill('SIGKILL');
      expect((await waiting).body.outcome).toBe('applied warn');
    });

    it('a hung effect: the deadline answers 500, records the error and releases the lock', async () => {
      let hang = true;
      const { A, storage } = await pair({
        webhooks: { dispatchMs: 100 },
        effects: effects([], { warn: () => (hang ? new Promise(() => {}) : undefined) }),
      });
      const body = actionBody({ effect: 'warn', item: post, moderator: true });
      expect((await deliver(A.ts, body)).status).toBe(500);
      const [row] = await storage.find('webhook_events', {});
      expect(row!.error).toBeTruthy();
      hang = false;
      expect((await deliver(A.ts, body)).body.outcome).toBe('applied warn');
    });

    it('the slot and the lock deadlines answer 500', async () => {
      const held = barrier();
      const { A } = await pair({ webhooks: { maxConcurrent: 1, waitMs: 100 }, testHooks: { afterEffects: () => held.wait() } });
      const first = deliver(A.ts, actionBody({ effect: 'warn', item: post, moderator: true }));
      await held.arrived;
      // No slot free within waitMs.
      expect((await deliver(A.ts, actionBody({ effect: 'warn', item: post, moderator: true, reason: 'other' }))).status).toBe(500);
      held.open();
      await first;

      const held2 = barrier();
      const { A: C, B: D } = await pair({ testHooks: { afterEffects: () => held2.wait() } }, { webhooks: { waitMs: 100 } });
      const body = actionBody({ effect: 'warn', item: post, moderator: true, reason: 'same' });
      const holder = deliver(C.ts, body);
      await held2.arrived;
      // The copy's lock isn't free within waitMs.
      expect((await deliver(D.ts, body)).status).toBe(500);
      held2.open();
      await holder;
    });
  });

  describe('different bodies for one item', () => {
    async function race(a: string, b: string, setupApps?: (A: App, B: App) => Promise<void>) {
      const atA = barrier();
      const atB = barrier();
      // Only the raced deliveries wait at the barriers, not those of setupApps.
      let armed = false;
      const { A, B, storage } = await pair(
        { testHooks: { beforeLedgerTx: () => (armed ? atA.wait() : undefined) } },
        { testHooks: { beforeLedgerTx: () => (armed ? atB.wait() : undefined) } },
      );
      await setupApps?.(A, B);
      armed = true;
      const ra = deliver(A.ts, a);
      const rb = deliver(B.ts, b);
      await Promise.all([atA.arrived, atB.arrived]);
      atA.open();
      atB.open();
      return { results: await Promise.all([ra, rb]), A, B, storage };
    }

    it('two rule hits: one enforcement, one notice', async () => {
      const { storage } = await race(actionBody({ effect: 'remove', item: post, rule: 'R1' }), actionBody({ effect: 'remove', item: post, rule: 'R2' }));
      expect(await storage.count('enforcements', { ref: 'post:p_1', effect: 'remove' })).toBe(1);
      expect(await storage.count('notifications', { userId: 'u_author' })).toBe(1);
    });

    it("a rule hit and a moderator decision: one enforcement; a losing ban's banked content is removed", async () => {
      const { storage, A, B } = await race(actionBody({ effect: 'ban', item: photo, rule: 'R1' }), actionBody({ effect: 'ban', item: photo, moderator: true }));
      expect(await storage.count('enforcements', { ref: 'photo:ph_1', effect: 'ban', reversedAt: null })).toBe(1);
      await tick(50);
      expect([...A.banked, ...B.banked]).toHaveLength(2);
      expect([...A.unbanked, ...B.unbanked]).toHaveLength(1);
    });

    it('two Ignores of a held photo: the hold is reversed once', async () => {
      const { storage } = await race(photoIgnore, photoIgnore2, async (A) => {
        await deliver(A.ts, actionBody({ effect: 'hold', item: photo, rule: 'R1' }));
      });
      const holds = await storage.find('enforcements', { ref: 'photo:ph_1', effect: 'hold' });
      expect(holds).toHaveLength(1);
      expect(holds[0]!.reversedAt).not.toBeNull();
    });
  });

  describe('reports and appeals', () => {
    it('a report inserted by one instance is sent by the other\'s poll; a crash after insert leaves it due', async () => {
      const { A, B } = await pair();
      await A.ts.report({ reporter: user('u_rep'), target: postRef, policy: 'spam' });
      // A "crashes": it never polls. B's poll sends the report.
      await A.ts.close();
      expect(await B.ts.deliver()).toMatchObject({ reports: 1 });
      expect((await B.ts.reportsBy(user('u_rep')))[0]).toMatchObject({ status: 'submitted' });
    });

    it('two concurrent reports: one is created, the other is a duplicate', async () => {
      const { A, B } = await pair();
      const results = await Promise.allSettled([
        A.ts.report({ reporter: user('u_rep'), target: postRef, policy: 'spam' }),
        B.ts.report({ reporter: user('u_rep'), target: postRef, policy: 'spam' }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'duplicate' } });
    });

    it('an appeal decided on both instances at once is decided once', async () => {
      const { A, B, storage } = await pair();
      await deliver(A.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
      const [enf] = await A.ts.enforcementsFor(user('u_author'));
      const appeal = await A.ts.appeal({ user: user('u_author'), enforcementId: enf!.id, reason: 'please' });
      await A.ts.deliver();
      const body = appealBody(appeal.id, post);
      const results = await Promise.all([deliver(A.ts, body), deliver(B.ts, body)]);
      expect(results.map((r) => r.body.outcome).sort()).toEqual(['already accepted', 'appeal accepted; reversed'].sort());
      expect(await storage.count('notifications', { userId: 'u_author', kind: 'appeal_accepted' })).toBe(1);
    });
  });
});
