// Item sync, the delivery poller's claims, and Coop's answers (design-storage.md §3, §4, §13).
import { describe, expect, it, vi } from 'vitest';

import { backoffDelay, classifyCoopResponse, CoopRetryableError, type DeliveryTable, type TrustSafetyOptions } from '@tskit/core';

import { storageFactories } from '../../kysely/test/storages.js';
import { type App, Clock, coopError, makeApp } from './harness.js';

const post = { entity: 'post', id: 'p_1' };
const user = (id: string) => ({ entity: 'user', id });
const itemTypeMissing = { errors: [{ status: 400, title: 'We could not find an Item Type with the given ID', detail: 'T_post' }] };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/**
 * Holds a send until another one is in flight too, or `alone()` says none will come (for at most
 * 2 s), so that whether sends overlap doesn't depend on how fast the database claims rows.
 */
async function awaitPartner(inFlight: () => number, alone: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && inFlight() < 2 && !alone(); i++) await tick(5);
}

function barrier() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const arrived = new Promise<void>((r) => (reached = r));
  return {
    wait: async () => {
      reached();
      await opened;
    },
    open,
    arrived,
  };
}

describe('classifyCoopResponse', () => {
  it.each([
    [200, undefined, 'sent'],
    [202, undefined, 'sent'],
    [400, itemTypeMissing, 'retryable'],
    // /report looks up the reported, thread and additional items: the lag can come beside another error.
    [400, { errors: [{ title: 'Invalid reason' }, { title: 'We could not find an Item Type for additionalItems[0]' }] }, 'retryable'],
    [400, { errors: [{ title: 'Field "title" is required' }] }, 'rejected'],
    [400, 'not json', 'rejected'],
    [413, undefined, 'rejected'],
    [422, undefined, 'rejected'],
    [401, undefined, 'misconfigured'],
    [403, undefined, 'misconfigured'],
    [404, undefined, 'retryable'],
    [429, undefined, 'retryable'],
    [500, undefined, 'retryable'],
    [503, undefined, 'retryable'],
    [undefined, undefined, 'retryable'],
    [0, undefined, 'retryable'],
  ] as const)('%s %j → %s', (status, body, outcome) => {
    expect(classifyCoopResponse(status, body)).toBe(outcome);
  });

  it('backoff runs 1s, 5s, 30s, 2m, 10m and then stays at 10m', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map((n) => backoffDelay(n))).toEqual([1_000, 5_000, 30_000, 120_000, 600_000, 600_000, 600_000]);
  });
});

describe.each(storageFactories)('item sync and delivery on %s', (_name, make) => {
  async function setup(overrides: Partial<TrustSafetyOptions<unknown>> = {}) {
    const { storage, db } = await make();
    const app = await makeApp({ storage, overrides });
    const appTx = <R>(fn: (tx: unknown) => Promise<R>): Promise<R> => (db ? db.transaction().execute(fn) : storage.transaction((t) => fn(t.handle)));
    const item = (ref = post) => app.ts.storage.get('items', `${ref.entity}:${ref.id}`);
    return { ...app, appTx, item };
  }
  const events = (app: App) => {
    const seen: string[] = [];
    app.ts.on('item.rejected', (e) => void seen.push(`item.rejected ${e.ref.entity}:${e.ref.id}`));
    app.ts.on('delivery.rejected', (e) => void seen.push(`delivery.rejected ${e.kind}`));
    app.ts.on('delivery.misconfigured', (e) => void seen.push(`delivery.misconfigured ${e.kind} ${e.status}`));
    return seen;
  };

  describe('syncItem', () => {
    it('sends the current data; gone when the loader returns nothing', async () => {
      const app = await setup();
      expect(await app.ts.syncItem(post)).toEqual({ status: 'sent' });
      expect(app.coop.calls).toHaveLength(1);
      app.db.posts.delete('p_1');
      expect(await app.ts.syncItem(post)).toEqual({ status: 'gone' });
      expect(app.coop.calls).toHaveLength(1);
      expect(await app.ts.syncStatus(post)).toEqual({ pending: false, lastError: null, rejectedAt: null });
    });

    it('rejected: emits item.rejected and records it; a 2xx after the rejection clears it', async () => {
      const app = await setup();
      const seen = events(app);
      await app.ts.enqueueSync(post);
      app.coop.failWith = coopError(422);
      expect(await app.ts.syncItem(post)).toEqual({ status: 'rejected', error: 'HTTP 422' });
      expect(seen).toEqual(['item.rejected post:p_1']);
      expect(await app.ts.syncStatus(post)).toMatchObject({ pending: false, lastError: 'HTTP 422', rejectedAt: expect.any(String) });
      app.coop.failWith = null;
      expect(await app.ts.syncItem(post)).toEqual({ status: 'sent' });
      expect(await app.ts.syncStatus(post)).toEqual({ pending: false, lastError: null, rejectedAt: null });
    });

    it('a resend of the same version keeps sent_seq; an edit gets a new one', async () => {
      const app = await setup();
      await app.ts.syncItem(post);
      const first = (await app.item())!;
      await app.ts.syncItem(post);
      expect((await app.item())!.sentSeq).toBe(first.sentSeq);
      app.db.posts.get('p_1')!.title = 'Edited';
      await app.ts.syncItem(post);
      expect((await app.item())!.sentSeq).toBeGreaterThan(first.sentSeq!);
      expect((await app.item())!.sentVersion).not.toBe(first.sentVersion);
    });

    it('a throw records last_error when called directly, and leaves claimed_until and attempts alone', async () => {
      const app = await setup();
      await app.ts.enqueueSync(post);
      const claimed = await app.ts.storage.claim('items', 'post:p_1', app.clock.t, app.clock.t + 60_000);
      app.coop.failWith = coopError(503);
      const e = await app.ts.syncItem(post).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CoopRetryableError);
      expect(e).toMatchObject({ status: 503, misconfigured: false });
      expect(await app.item()).toMatchObject({ lastError: 'HTTP 503', claimedUntil: claimed!.claimedUntil, attempts: 1, queuedGen: 1, doneGen: 0 });
    });

    it('a 400 for an item type Coop has not cached yet is retried and leaves the item pending', async () => {
      const app = await setup();
      await app.ts.enqueueSync(post);
      app.coop.failWith = coopError(400, itemTypeMissing);
      expect(await app.ts.deliver()).toMatchObject({ items: 1 });
      expect(await app.ts.syncStatus(post)).toMatchObject({ pending: true, rejectedAt: null });
      app.coop.failWith = null;
      app.clock.advance(1_000);
      expect(await app.ts.deliver()).toMatchObject({ items: 1 });
      expect(await app.ts.syncStatus(post)).toMatchObject({ pending: false });
    });

    it('401 throws CoopRetryableError { misconfigured: true }, emits delivery.misconfigured and leaves the item pending', async () => {
      const app = await setup();
      const seen = events(app);
      await app.ts.enqueueSync(post);
      app.coop.failWith = coopError(401);
      await expect(app.ts.syncItem(post)).rejects.toMatchObject({ name: 'CoopRetryableError', status: 401, misconfigured: true });
      expect(seen).toEqual(['delivery.misconfigured item 401']);
      await app.ts.deliver();
      expect(await app.item()).toMatchObject({ queuedGen: 1, doneGen: 0, claimedUntil: null, attempts: 1, nextAttemptAt: app.clock.t + 1_000 });
    });

    it('a network failure (not a CoopError) is retryable', async () => {
      const app = await setup();
      app.coop.failWith = new TypeError('fetch failed');
      await expect(app.ts.syncItem(post)).rejects.toBeInstanceOf(CoopRetryableError);
    });
  });

  describe('claims', () => {
    it('an enqueue during a send causes no second sync in flight; the item is sent again after the first finishes', async () => {
      const sending = barrier();
      let first = true;
      let inFlight = 0;
      let most = 0;
      const app = await setup({ delivery: { intervalMs: false, concurrency: 4 } });
      const submitItems = app.coop.submitItems;
      app.coop.submitItems = async (items) => {
        most = Math.max(most, ++inFlight);
        if (first) {
          first = false;
          await sending.wait();
        }
        inFlight--;
        return submitItems(items);
      };
      await app.ts.enqueueSync(post);
      const delivering = app.ts.deliver();
      await sending.arrived;
      app.db.posts.get('p_1')!.title = 'Edited';
      await app.ts.enqueueSync(post);
      await tick(20);
      sending.open();
      expect(await delivering).toMatchObject({ items: 2 });
      expect(most).toBe(1);
      expect(app.coop.calls.map((c) => (c.payload as { items: { data: { title: string } }[] }).items[0]!.data.title)).toEqual(['Cheap watches', 'Edited']);
      expect(await app.item()).toMatchObject({ queuedGen: 2, doneGen: 2, claimedUntil: null, attempts: 0 });
    });

    it('an expired claim is sent again; the late finisher does not clear the new claim', async () => {
      const held = barrier();
      let hold = true;
      const warnings: string[] = [];
      const app = await setup({
        testHooks: {
          beforeItemSend: () => (hold ? ((hold = false), held.wait()) : undefined),
        },
        log: { info() {}, warn: (m: string) => void warnings.push(m), error() {} },
      });
      // The override replaced the harness clock: use real time, and claim by hand to expire.
      await app.ts.enqueueSync(post);
      const late = app.ts.deliver();
      await held.arrived;
      const expired = (await app.item())!.claimedUntil!;
      // Another sender takes the row over once the claim has expired.
      const mine = expired + 60_000;
      expect(await app.ts.storage.claim('items', 'post:p_1', expired, mine)).toBeTruthy();
      held.open();
      await late;
      expect(warnings).toContainEqual(expect.stringContaining('claim lost'));
      expect(await app.item()).toMatchObject({ claimedUntil: mine, attempts: 2 });
    });

    it("a direct syncItem during a poller claim doesn't clear it", async () => {
      const app = await setup();
      await app.ts.enqueueSync(post);
      const claimed = await app.ts.storage.claim('items', 'post:p_1', app.clock.t, app.clock.t + 60_000);
      expect(await app.ts.syncItem(post)).toEqual({ status: 'sent' });
      expect(await app.item()).toMatchObject({ claimedUntil: claimed!.claimedUntil, attempts: 1, doneGen: 1 });
    });

    it('a loader throw records last_error and backs off; the backoff repeats its last step', async () => {
      let broken = true;
      const clock = new Clock();
      const app = await setup({
        delivery: { intervalMs: false, backoffMs: [1_000, 5_000] },
        load: {
          post: () => {
            if (broken) throw new Error('db hiccup');
            return { title: 't', body: 'b', author: 'u_author' };
          },
          user: () => null,
          comment: () => null,
          photo: () => null,
        },
        testHooks: { now: clock.now },
      });
      await app.ts.enqueueSync(post);
      const steps: number[] = [];
      for (let i = 0; i < 3; i++) {
        await app.ts.storage.update('items', { ref: 'post:p_1' }, { nextAttemptAt: 0 });
        expect(await app.ts.deliver()).toMatchObject({ items: 1 });
        const row = (await app.item())!;
        expect(row).toMatchObject({ lastError: 'db hiccup', claimedUntil: null, attempts: i + 1 });
        steps.push(row.nextAttemptAt - clock.t);
      }
      expect(steps).toEqual([1_000, 5_000, 5_000]);
      broken = false;
      await app.ts.storage.update('items', { ref: 'post:p_1' }, { nextAttemptAt: 0 });
      await app.ts.deliver();
      expect(await app.item()).toMatchObject({ lastError: null, attempts: 0, doneGen: 1 });
    });

    it('with a slow Coop and more due reports than concurrency, each report is sent once', async () => {
      const app = await setup({ delivery: { intervalMs: false, concurrency: 2 } });
      let inFlight = 0;
      let most = 0;
      const sent: string[] = [];
      app.coop.submitReport = async (report: unknown) => {
        most = Math.max(most, ++inFlight);
        await awaitPartner(() => inFlight, () => sent.length >= 4);
        await tick(5);
        inFlight--;
        sent.push((report as { reportedItem: { id: string } }).reportedItem.id);
        return { reportId: `coop-${sent.length}` };
      };
      // Five items: reports on one item go one at a time.
      for (const id of ['u_rep', 'u_rep2', 'u_x1', 'u_x2', 'u_x3']) {
        app.db.users.set(id, { username: id });
        app.db.posts.set(`p_${id}`, { title: 't', body: 'b', author: 'u_author' });
        await app.ts.report({ reporter: user(id), target: { entity: 'post', id: `p_${id}` }, policy: 'spam' });
      }
      expect(await app.ts.deliver()).toMatchObject({ reports: 5 });
      expect(sent).toHaveLength(5);
      expect(most).toBe(2);
      expect(await app.ts.storage.count('reports', { status: 'submitted' })).toBe(5);
    });

    it('deliver() beside the poller and another deliver() keeps to `concurrency`', async () => {
      const app = await setup({ delivery: { intervalMs: 5, concurrency: 2 } });
      let inFlight = 0;
      let most = 0;
      const submitItems = app.coop.submitItems;
      app.coop.submitItems = async (items) => {
        most = Math.max(most, ++inFlight);
        await awaitPartner(() => inFlight, () => app.coop.calls.length >= 11);
        await tick(5);
        inFlight--;
        return submitItems(items);
      };
      for (let i = 0; i < 12; i++) {
        app.db.posts.set(`p${i}`, { title: 't', body: 'b', author: 'u_author' });
        await app.ts.enqueueSync({ entity: 'post', id: `p${i}` });
      }
      await Promise.all([app.ts.deliver(), app.ts.deliver()]);
      await vi.waitFor(() => expect(app.coop.calls).toHaveLength(12), { timeout: 30_000, interval: 10 });
      await app.ts.close();
      expect(most).toBe(2);
    });

    it('deliver({ maxMs }) stops waiting for a slot the poller holds', async () => {
      const sending = barrier();
      const app = await setup({ delivery: { intervalMs: 5, concurrency: 1 } });
      app.coop.submitItems = async () => {
        await sending.wait();
        return {};
      };
      for (const id of ['p_1', 'p_2']) {
        app.db.posts.set(id, { title: id, body: 'b', author: 'u_author' });
        await app.ts.enqueueSync({ entity: 'post', id });
      }
      await sending.arrived;
      // The poller's send holds the only slot until the barrier opens.
      expect(await app.ts.deliver({ maxMs: 30 })).toEqual({ items: 0, reports: 0, appeals: 0 });
      sending.open();
      await app.ts.close();
    });

    it('deliver({ maxMs }) longer than a timer can hold still waits for a slot', async () => {
      const sending = barrier();
      const app = await setup({ delivery: { intervalMs: 5, concurrency: 1 } });
      app.coop.submitItems = async () => {
        await sending.wait();
        return {};
      };
      for (const id of ['p_1', 'p_2']) {
        app.db.posts.set(id, { title: id, body: 'b', author: 'u_author' });
        await app.ts.enqueueSync({ entity: 'post', id });
      }
      await sending.arrived;
      const delivering = app.ts.deliver({ maxMs: 30 * 24 * 3600_000 });
      await tick(50);
      sending.open();
      await delivering;
      await app.ts.close();
      expect(await app.ts.syncStatus({ entity: 'post', id: 'p_2' })).toMatchObject({ pending: false });
    });

    it('a queued ref whose entity is no longer configured is finished as rejected', async () => {
      const app = await setup();
      await app.ts.storage.enqueueItem('gone:x1', app.clock.t);
      const rejected: string[] = [];
      app.ts.on('item.rejected', (e) => void rejected.push(e.error.message));
      expect(await app.ts.deliver()).toMatchObject({ items: 1 });
      expect(await app.ts.storage.get('items', 'gone:x1')).toMatchObject({ doneGen: 1, rejectedAt: expect.any(String), claimedUntil: null, attempts: 0 });
      expect(rejected).toEqual(["'gone:x1' is not an item of a configured entity"]);
      expect(app.coop.calls).toHaveLength(0);
      expect(await app.ts.deliver()).toEqual({ items: 0, reports: 0, appeals: 0 });
    });

    it('with 1,000 due items and one report, the report is claimed first', async () => {
      const app = await setup();
      // In batches: 1,000 round trips one after another take seconds on a busy Postgres.
      for (let i = 0; i < 1000; i += 20) {
        await Promise.all(Array.from({ length: 20 }, (_, j) => app.ts.enqueueSync({ entity: 'post', id: `p${i + j}` })));
      }
      await app.ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' });
      expect(await app.ts.deliver({ limit: 1 })).toEqual({ items: 0, reports: 1, appeals: 0 });
    });

    it('a lost claim picks again', async () => {
      let steal = true;
      const clock = new Clock();
      const app: App = await setup({
        testHooks: {
          now: clock.now,
          afterPick: async (table: DeliveryTable, key: string) => {
            if (!steal) return;
            steal = false;
            // Another instance claims the row between this pick and its claim.
            await app.ts.storage.claim(table, key, clock.t, clock.t + 60_000);
          },
        },
      });
      await app.ts.enqueueSync({ entity: 'post', id: 'p_1' });
      await app.ts.enqueueSync({ entity: 'comment', id: 'c_1' });
      expect(await app.ts.deliver()).toMatchObject({ items: 1 });
      expect(app.coop.calls).toHaveLength(1);
    });

    it('deliver({ maxMs }) stops claiming at maxMs and awaits in-flight sends', async () => {
      const app = await setup({ delivery: { intervalMs: false, concurrency: 1 } });
      const submitItems = app.coop.submitItems;
      let finished = 0;
      app.coop.submitItems = async (items) => {
        // The send takes 60 ms on the delivery clock.
        app.clock.advance(60);
        await tick(1);
        const r = await submitItems(items);
        finished++;
        return r;
      };
      for (const id of ['p_1', 'p_2', 'p_3']) {
        app.db.posts.set(id, { title: id, body: 'b', author: 'u_author' });
        await app.ts.enqueueSync({ entity: 'post', id });
      }
      expect(await app.ts.deliver({ maxMs: 30 })).toMatchObject({ items: 1 });
      expect(finished).toBe(1);
      expect(app.coop.calls).toHaveLength(1);
      expect(await app.ts.storage.count('items', { claimedUntil: { notNull: true } })).toBe(0);
      expect(await app.ts.deliver({ limit: 1 })).toMatchObject({ items: 1 });
    });

    it('close() awaits in-flight sends and makes no new claims', async () => {
      const sending = barrier();
      const app = await setup({ delivery: { intervalMs: false, concurrency: 1 } });
      app.coop.submitReport = async () => {
        await sending.wait();
        return { reportId: 'c1' };
      };
      await app.ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' });
      await app.ts.enqueueSync(post);
      const delivering = app.ts.deliver();
      await sending.arrived;
      let closed = false;
      const closing = app.ts.close().then(() => (closed = true));
      await tick(20);
      expect(closed).toBe(false);
      sending.open();
      await closing;
      await delivering;
      // The report's send finished and recorded; the item was never claimed.
      expect((await app.ts.reportsBy(user('u_rep')))[0]).toMatchObject({ status: 'submitted' });
      expect(await app.item()).toMatchObject({ claimedUntil: null, attempts: 0, queuedGen: 1, doneGen: 0 });
      expect(await app.ts.deliver()).toEqual({ items: 0, reports: 0, appeals: 0 });
    });

    it('the poller sends within a tick once ready, at most `concurrency` at a time', async () => {
      const app = await setup({ delivery: { intervalMs: 10, concurrency: 2 } });
      let inFlight = 0;
      let most = 0;
      const submitItems = app.coop.submitItems;
      app.coop.submitItems = async (items) => {
        most = Math.max(most, ++inFlight);
        await tick(5);
        inFlight--;
        return submitItems(items);
      };
      for (const id of ['p_1', 'p_2', 'p_3', 'p_4']) {
        app.db.posts.set(id, { title: id, body: 'b', author: 'u_author' });
        await app.ts.enqueueSync({ entity: 'post', id });
      }
      // Real timers drive the poller: wait for the sends, however slow the machine.
      await vi.waitFor(() => expect(app.coop.calls).toHaveLength(4), { timeout: 30_000, interval: 10 });
      await app.ts.close();
      expect(app.coop.calls).toHaveLength(4);
      expect(most).toBeLessThanOrEqual(2);
    });
  });

  describe('reports and appeals', () => {
    it('reports on one item are sent one at a time, so Coop adds the second to the first one\'s job', async () => {
      const app = await setup({ delivery: { intervalMs: false, concurrency: 4 } });
      let inFlight = 0;
      let most = 0;
      app.coop.submitReport = async () => {
        most = Math.max(most, ++inFlight);
        await tick(10);
        inFlight--;
        return { reportId: `coop-${Math.random()}` };
      };
      for (const id of ['u_rep', 'u_rep2', 'u_x1']) {
        app.db.users.set(id, { username: id });
        await app.ts.report({ reporter: user(id), target: post, policy: 'spam' });
      }
      expect(await app.ts.deliver()).toMatchObject({ reports: 3 });
      expect(most).toBe(1);
      expect(await app.ts.storage.count('reports', { status: 'submitted' })).toBe(3);
    });

    it('a joined report is sent by the next poll; a library-owned one too', async () => {
      const app = await setup();
      await app.appTx((tx) => app.ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' }, { tx }));
      await app.ts.report({ reporter: user('u_rep2'), target: post, policy: 'spam' });
      expect(await app.ts.deliver()).toMatchObject({ reports: 2 });
      expect((await app.ts.storage.find('reports', {})).map((r) => r.status)).toEqual(['submitted', 'submitted']);
    });

    it('a report left by an instance that never polled is sent by another instance on the same storage', async () => {
      const { storage } = await make();
      const first = await makeApp({ storage });
      await first.ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' });
      await first.ts.close();
      const second = await makeApp({ storage });
      expect(await second.ts.deliver()).toMatchObject({ reports: 1 });
      expect(second.coop.calls.map((c) => c.kind)).toEqual(['report']);
    });

    it('a 400 marks the report failed and allows a new report; 5xx and 401 retry', async () => {
      const app = await setup();
      const seen = events(app);
      app.coop.failWith = coopError(503);
      await app.ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' });
      await app.ts.deliver();
      expect(await app.ts.storage.find('reports', {})).toMatchObject([{ status: 'pending', attempts: 1, lastError: 'HTTP 503' }]);
      app.coop.failWith = coopError(401);
      app.clock.advance(1_000);
      await app.ts.deliver();
      expect(seen).toEqual(['delivery.misconfigured report 401']);
      app.coop.failWith = coopError(400, { errors: [{ title: 'Bad reason' }] });
      app.clock.advance(5_000);
      await app.ts.deliver();
      expect(await app.ts.storage.find('reports', {})).toMatchObject([{ status: 'failed', lastError: 'HTTP 400' }]);
      expect(seen.at(-1)).toBe('delivery.rejected report');
      app.coop.failWith = null;
      await app.ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' });
      await app.ts.deliver();
      expect((await app.ts.reportsBy(user('u_rep'))).map((r) => r.status)).toEqual(expect.arrayContaining(['failed', 'submitted']));
    });

    it('an appeal is sent by the poller and recorded as submitted', async () => {
      const app = await setup();
      await app.ts.recordEnforcement({ ref: post, effect: 'remove', by: 'moderator', state: 'removed' });
      const enf = (await app.ts.storage.find('enforcements', {}))[0]!;
      await app.ts.storage.update('enforcements', { id: enf.id }, { appealable: true });
      app.coop.submitAppeal = async () => ({ appealId: 'coop-a1' });
      const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf.id, reason: 'please' });
      expect(await app.ts.deliver()).toMatchObject({ appeals: 1 });
      expect(await app.ts.storage.get('appeals', appeal.id)).toMatchObject({ status: 'submitted', coopAppealId: 'coop-a1', claimedUntil: null, attempts: 0 });
    });
  });
});
