// Two TrustSafety instances on one Postgres database (`pnpm test:pg`). Interleavings are forced
// with barriers through `testHooks`; no random latency.
import { spawn } from 'node:child_process';

import { bodyHash, type EffectHandler, fnv1a32, LOCK_KINDS, type OutboxRow, type TestHooks, type TrustSafetyOptions } from '@tskit/core';
import { kyselyStorage } from '@tskit/kysely';
import { describe, expect, it } from 'vitest';

import { actionBody, type App, deliver, makeApp, signBody } from '../../core/test/harness.js';
import { freshSchema, PG_URL, pgDb, pgUrl } from './storages.js';

const post = { id: 'p_1', typeId: 'T_post' };
const postRef = { entity: 'post', id: 'p_1' };
const photo = { id: 'ph_1', typeId: 'T_photo' };
const user = (id: string) => ({ entity: 'user', id });
const author = { id: 'u_author', typeId: 'T_user' };
const photoIgnore = JSON.stringify({ ...photo, data: { caption: 'sunset', owner: author, image: { url: 'http://app.test/media/ph_1.png', hashes: {}, matchedBanks: [] } } });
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
  const B = await makeApp({ storage: kyselyStorage(dbB, { schema }), overrides: b });
  return { A, B, storage: storageA };
}

describe.runIf(PG_URL)('multiple instances on Postgres', () => {
  describe('submit order', () => {
    it('the version sent last is the one committed last, with and without tx', async () => {
      const hold = barrier();
      let title = 'v1';
      const load = (id: string) => (id === 'p_1' ? { title, body: 'b', author: 'u_author' } : null);
      const loads = { post: load, user: () => null, comment: () => null, photo: () => null };
      let holdNext = true;
      const testHooks: TestHooks = {
        afterLoad: async () => {
          if (holdNext) {
            holdNext = false;
            await hold.wait();
          }
        },
      };
      const { A, B, storage } = await pair({ load: loads, testHooks }, { load: loads });
      const first = A.ts.submit(postRef);
      await hold.arrived;
      title = 'v2';
      let secondLoaded = false;
      const second = B.ts.submit(postRef).then((r) => ((secondLoaded = true), r));
      await tick(50);
      // B waits on the item lock A holds.
      expect(secondLoaded).toBe(false);
      hold.open();
      await Promise.all([first, second]);
      const rows = await storage.find('outbox', { orderKey: 'item:post:p_1' }, { orderBy: 'pos' });
      expect(rows.map((r) => (r.payload as { items: { data: { title: string } }[] }).items[0]!.data.title)).toEqual(['v1', 'v2']);

      // Joined: the app's transaction holds the item lock until it commits.
      const db = await pgDb();
      const appCommitted = barrier();
      title = 'v3';
      const joined = db.transaction().execute(async (tx) => {
        await A.ts.submit(postRef, undefined, { tx });
        await appCommitted.wait();
      });
      await appCommitted.arrived;
      title = 'v4';
      const after = B.ts.submit(postRef);
      await tick(50);
      appCommitted.open();
      await Promise.all([joined, after]);
      const all = await storage.find('outbox', { orderKey: 'item:post:p_1' }, { orderBy: 'pos' });
      expect(all.map((r) => (r.payload as { items: { data: { title: string } }[] }).items[0]!.data.title)).toEqual(['v1', 'v2', 'v3', 'v4']);
    });
  });

  describe('outbox', () => {
    it('claims: 10 keys with 20 rows each are each sent once, each key in pos order', async () => {
      const { A, B, storage } = await pair();
      const sent: string[] = [];
      for (const app of [A, B]) app.coop.submitItems = async (items: unknown) => (sent.push((items as { data: { title: string } }[])[0]!.data.title), {});
      for (let i = 0; i < 200; i++) {
        const key = i % 10;
        A.db.posts.set(`p${key}`, { title: `${key}:${Math.floor(i / 10)}`, body: 'b', author: 'u_author' });
        await A.ts.submit({ entity: 'post', id: `p${key}` });
      }
      await Promise.all([A.ts.drain(), B.ts.drain(), A.ts.drain(), B.ts.drain()]);
      expect(sent).toHaveLength(200);
      expect(new Set(sent).size).toBe(200);
      for (let key = 0; key < 10; key++) {
        const seq = sent.filter((t) => t.startsWith(`${key}:`)).map((t) => Number(t.split(':')[1]));
        expect(seq).toEqual([...seq].sort((x, y) => x - y));
      }
      expect(await storage.count('outbox', { status: 'pending' })).toBe(0);
    });

    it('a late record between a claim read and its UPDATE: no re-send, no second park', async () => {
      let now = 1_000_000;
      const clock = () => now;
      const atRead = barrier();
      const atRecord = barrier();
      const parked: OutboxRow[] = [];
      const { A, B, storage } = await pair({ testHooks: { now: clock, afterClaimRead: (rows) => (rows.length ? atRead.wait() : undefined) } }, { testHooks: { now: clock, beforeRecord: () => atRecord.wait() } });
      A.ts.on('outbox.parked', ({ row }) => void parked.push(row));
      B.ts.on('outbox.parked', ({ row }) => void parked.push(row));
      await A.ts.submit(postRef);
      const bDrain = B.ts.drain();
      await atRecord.arrived;
      // B's lease ends; A reads the row as due.
      now += 120_000;
      const aDrain = A.ts.drain();
      await atRead.arrived;
      atRecord.open();
      await bDrain;
      atRead.open();
      await aDrain;
      expect(A.coop.calls.length + B.coop.calls.length).toBe(1);
      expect(parked).toEqual([]);
      expect((await storage.find('outbox', {}))[0]).toMatchObject({ status: 'done', attempts: 1 });
    });

    it('lease expiry: the other instance re-sends once, and the first record is fenced off', async () => {
      let now = 1_000_000;
      const clock = () => now;
      const held = barrier();
      const warnings: string[] = [];
      const { A, B, storage } = await pair(
        { testHooks: { now: clock, beforeRecord: () => held.wait() }, log: { info() {}, warn: (m: string) => void warnings.push(m), error() {} } },
        { testHooks: { now: clock } },
      );
      await A.ts.submit(postRef);
      const aDrain = A.ts.drain();
      await held.arrived;
      now += 120_000;
      await B.ts.drain();
      held.open();
      await aDrain;
      expect(A.coop.calls).toHaveLength(1);
      expect(B.coop.calls).toHaveLength(1);
      expect(warnings).toContainEqual(expect.stringContaining('claim lost'));
      expect((await storage.find('outbox', {}))[0]).toMatchObject({ status: 'done', attempts: 2, claimToken: null });
    });

    it('with a 5 s clock offset, order still follows pos', async () => {
      let now = 1_000_000;
      const { A, B } = await pair({ testHooks: { now: () => now } }, { testHooks: { now: () => now - 5_000 } });
      const sent: string[] = [];
      for (const app of [A, B]) app.coop.submitItems = async (items: unknown) => (sent.push((items as { data: { title: string } }[])[0]!.data.title), {});
      for (const [i, app] of [A, B, A, B].entries()) {
        app.db.posts.set('p_1', { title: `v${i}`, body: 'b', author: 'u_author' });
        await app.ts.submit(postRef);
      }
      now += 10_000;
      await Promise.all([A.ts.drain(), B.ts.drain()]);
      expect(sent).toEqual(['v0', 'v1', 'v2', 'v3']);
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
      const { A, B, storage } = await pair({ testHooks: { beforeLedgerTx: () => atA.wait() } }, { testHooks: { beforeLedgerTx: () => atB.wait() } });
      await setupApps?.(A, B);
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
      const { storage } = await race(photoIgnore, photoIgnore, async (A) => {
        await deliver(A.ts, actionBody({ effect: 'hold', item: photo, rule: 'R1' }));
      });
      const holds = await storage.find('enforcements', { ref: 'photo:ph_1', effect: 'hold' });
      expect(holds).toHaveLength(1);
      expect(holds[0]!.reversedAt).not.toBeNull();
    });
  });

  describe('reports and appeals', () => {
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
      await A.ts.drain();
      const body = appealBody(appeal.id, post);
      const results = await Promise.all([deliver(A.ts, body), deliver(B.ts, body)]);
      expect(results.map((r) => r.body.outcome).sort()).toEqual(['already accepted', 'appeal accepted; reversed'].sort());
      expect(await storage.count('notifications', { userId: 'u_author', kind: 'appeal_accepted' })).toBe(1);
    });
  });
});
