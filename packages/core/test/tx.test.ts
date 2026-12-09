import { describe, expect, it } from 'vitest';

import { ConnectionTimeoutError, type EntityRef, memoryStorage, type Storage, type TrustSafetyOptions } from '@tskit/core';
import { kyselyStorage } from '@tskit/kysely';

import { type AnyDb, sql, sqliteDb, storageFactories } from '../../kysely/test/storages.js';
import { makeApp } from './harness.js';

const post = { entity: 'post', id: 'p_1' };
const user = (id: string): EntityRef => ({ entity: 'user', id });
const WAIT = 200;

describe.each(storageFactories)('transactions and { tx } on %s', (name, make) => {
  const single = name !== 'postgres';

  async function setup(overrides: Partial<TrustSafetyOptions<unknown>> = {}) {
    const { storage, db } = await make({ waitMs: WAIT });
    const app = await makeApp({ storage, overrides });
    /** An app transaction: Kysely's on SQL storages, a library one on memory. */
    const appTx = <R>(fn: (tx: unknown) => Promise<R>): Promise<R> => (db ? db.transaction().execute(fn) : storage.transaction((t) => fn(t.handle)));
    return { ...app, storage, db, appTx };
  }

  it('enqueueSync in a rolled-back transaction leaves nothing pending; a committed one is sent by the next poll', async () => {
    const { ts, appTx, coop } = await setup();
    await expect(
      appTx(async (tx) => {
        await ts.enqueueSync(post, { tx });
        throw new Error('app rollback');
      }),
    ).rejects.toThrow('app rollback');
    expect(await ts.syncStatus(post)).toBeUndefined();
    expect(await ts.deliver()).toEqual({ items: 0, reports: 0, appeals: 0 });
    await appTx((tx) => ts.in(tx).enqueueSync(post));
    expect(await ts.syncStatus(post)).toEqual({ pending: true, lastError: null, rejectedAt: null });
    expect(await ts.deliver()).toEqual({ items: 1, reports: 0, appeals: 0 });
    expect(coop.calls.map((c) => c.kind)).toEqual(['item']);
    expect(await ts.syncStatus(post)).toEqual({ pending: false, lastError: null, rejectedAt: null });
  });

  it('methods and deliver throw before ready(); ready() succeeds once the database is migrated', async () => {
    const storage = name === 'sqlite' ? kyselyStorage(sqliteDb()) : (await make()).storage;
    const { ts } = await makeApp({ storage, ready: false });
    await expect(ts.status(post)).rejects.toThrow('call await ts.ready() first');
    await expect(ts.enqueueSync(post)).rejects.toThrow('call await ts.ready() first');
    await expect(ts.syncItem(post)).rejects.toThrow('call await ts.ready() first');
    expect(() => ts.deliver()).toThrow('call await ts.ready() first');
    if (name === 'sqlite') {
      await expect(ts.ready()).rejects.toThrow('missing tskit migrations: 0001_init; run `tskit migrate` or apply `tskit migrations sql`');
      await expect(ts.status(post)).rejects.toThrow('call await ts.ready() first');
      await storage.migrate();
    }
    await ts.ready();
    await expect(ts.status(post)).resolves.toMatchObject({ state: 'published' });
  });

  it('the first call after ready() can be a joined enqueueSync', async () => {
    const { ts, appTx } = await setup();
    await appTx((tx) => ts.enqueueSync(post, { tx }));
    expect(await ts.syncStatus(post)).toMatchObject({ pending: true });
  });

  it('syncItem refuses a transaction', async () => {
    const { ts, appTx } = await setup();
    await expect(appTx((tx) => ts.syncItem(post, { tx } as never))).rejects.toThrow(/syncItem takes no tx/);
  });

  it.runIf(single)('without tx inside an open app transaction, calls wait out waitMs, then reject; the app still commits', async () => {
    const { ts, appTx } = await setup();
    await appTx(async (tx) => {
      for (const call of [() => ts.enqueueSync(post), () => ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' }), () => ts.isActive(user('u_rep'))]) {
        const started = performance.now();
        await expect(call()).rejects.toBeInstanceOf(ConnectionTimeoutError);
        // Timers may fire a millisecond early; no upper bound, which would depend on the machine's load.
        expect(performance.now() - started).toBeGreaterThanOrEqual(WAIT - 5);
      }
      await expect(ts.isActive(user('u_rep'))).rejects.toThrow('pass { tx } to ts.isActive()');
      await expect(ts.enqueueSync(post)).rejects.toThrow('pass { tx } to ts.enqueueSync()');
      await ts.enqueueSync(post, { tx });
    });
    expect(await ts.syncStatus(post)).toMatchObject({ pending: true });
  });

  it.runIf(single)('a loader that queries the database instead of tx fails with the hook error; the database stays usable', async () => {
    let storageRef!: Storage;
    let dbRef: AnyDb | undefined;
    const { ts, appTx, storage, db } = await setup({
      load: {
        post: async () => {
          // Wrong: ignores { tx }, so it waits for the connection the transaction holds.
          if (dbRef) await sql`SELECT 1`.execute(dbRef);
          else await storageRef.count('items', {});
          return { title: 't', body: 'b', author: 'u_author' };
        },
        user: () => null,
        comment: () => null,
        photo: () => null,
      },
    });
    storageRef = storage;
    dbRef = db;
    const hookError = /hook load\.post did not finish in 0\.2 s \(does it query db instead of tx\?\)/;
    const report = { reporter: user('u_rep'), target: post, policy: 'spam' };
    await expect(ts.report(report)).rejects.toThrow(hookError);
    await expect(appTx((tx) => ts.report(report, { tx }))).rejects.toThrow(hookError);
    expect(await storage.count('reports', {})).toBe(0);
    await new Promise((r) => setTimeout(r, 20));
    await expect(ts.status(post)).resolves.toMatchObject({ state: 'published' });
  });

  it("a joined duplicate report answers duplicate without aborting the app's transaction", async () => {
    const { ts, appTx, storage } = await setup();
    await appTx(async (tx) => {
      const t = ts.in(tx);
      await t.report({ reporter: user('u_rep'), target: post, policy: 'spam' });
      await expect(t.report({ reporter: user('u_rep'), target: post, policy: 'spam' })).rejects.toMatchObject({ code: 'duplicate' });
      await t.notify(user('u_rep'), { kind: 'k', message: 'after the duplicate' });
    });
    expect(await storage.count('reports', {})).toBe(1);
    expect(await storage.count('notifications', { userId: 'u_rep' })).toBe(1);
  });

  it('ts.in(tx) forwards tx to every bound method and hook', async () => {
    const joins: unknown[] = [];
    const hookTx: unknown[] = [];
    const { storage, db } = await make();
    const spy: Storage = { ...storage, transaction: (fn, o) => (joins.push(o?.join), storage.transaction(fn, o)) };
    const load = (id: string, o: { tx?: unknown }) => (hookTx.push(o.tx), id === 'p_1' ? { title: 't', body: 'b', author: 'u_author' } : { username: id });
    const { ts } = await makeApp({ storage: spy, overrides: { load: { post: load, user: load, comment: () => null, photo: () => null } } });
    const run = <R>(fn: (tx: unknown) => Promise<R>) => (db ? db.transaction().execute(fn) : storage.transaction((t) => fn(t.handle)));
    await run(async (tx) => {
      joins.length = 0;
      hookTx.length = 0;
      const t = ts.in(tx);
      await t.enqueueSync(post);
      const rep = await t.report({ reporter: user('u_rep'), target: post, policy: 'spam' });
      const enf = await t.recordEnforcement({ ref: post, effect: 'gate:hold', state: 'held' });
      await t.notify(user('u_rep'), { kind: 'k', message: 'm' });
      await t.status(post);
      await t.me(user('u_rep'));
      await t.isActive(user('u_rep'));
      await t.enforcementsFor(user('u_author'));
      await t.enforcement(enf.id);
      await t.reportsBy(user('u_rep'));
      await t.inbox(user('u_rep')).list();
      await t.webhookEvents();
      await t.canView(user('u_rep'), post);
      await t.load(post);
      await t.ownerOf(post);
      expect(rep.status).toBe('pending');
      expect(joins.length).toBeGreaterThanOrEqual(12);
      expect(joins.every((j) => j === tx)).toBe(true);
      expect(hookTx.length).toBeGreaterThan(0);
      expect(hookTx.every((h) => h === tx)).toBe(true);
    });
  });

  it.runIf(name === 'postgres')('joined isolation: enqueueSync takes any level; report takes READ COMMITTED or SERIALIZABLE', async () => {
    const { ts, db } = await setup();
    for (const level of ['repeatable read', 'serializable'] as const) {
      await db!.transaction().setIsolationLevel(level).execute((tx) => ts.enqueueSync(post, { tx }));
    }
    expect(await ts.syncStatus(post)).toMatchObject({ pending: true });
    await expect(
      db!.transaction().setIsolationLevel('repeatable read').execute((tx) => ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' }, { tx })),
    ).rejects.toThrow(/can't be joined/);
    await expect(
      db!.transaction().setIsolationLevel('serializable').execute((tx) => ts.report({ reporter: user('u_rep'), target: post, policy: 'spam' }, { tx })),
    ).resolves.toMatchObject({ status: 'pending' });
  });

  it.runIf(name === 'postgres')('a joined report snapshots the uncommitted row through tx', async () => {
    let dbRef!: AnyDb;
    const { ts, db } = await setup({
      load: {
        post: async (id, o) => (await ((o.tx as AnyDb | undefined) ?? dbRef).selectFrom('app_posts').selectAll().where('id', '=', id).executeTakeFirst()) ?? null,
        user: () => null,
        comment: () => null,
        photo: () => null,
      },
    });
    dbRef = db!;
    await sql`CREATE TABLE app_posts (id text, title text, body text, author text)`.execute(db!);
    const row = await db!.transaction().execute(async (tx) => {
      await tx.insertInto('app_posts').values({ id: 'p_new', title: 'New', body: 'b', author: 'u_author' }).execute();
      return ts.report({ reporter: user('u_rep'), target: { entity: 'post', id: 'p_new' }, policy: 'spam', context: 'none' }, { tx });
    });
    expect((row.payload as { reportedItem: { data: { title: string } } }).reportedItem.data.title).toBe('New');
  });
});

describe('memory storage', () => {
  it('a library transaction handle from another storage is not a transaction', async () => {
    const a = memoryStorage();
    const b = memoryStorage();
    await expect(a.transaction((t) => b.transaction(async () => 1, { join: t.handle }))).rejects.toThrow(TypeError);
  });
});
