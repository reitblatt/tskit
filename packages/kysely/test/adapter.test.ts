import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  compileMigrations,
  createTable,
  createIndex,
  dropColumn,
  LockTimeout,
  memoryStorage,
  MIGRATIONS,
  preambleSql,
  migrationsSql,
  type EnforcementRow,
  migrationFiles,
  type NotificationRow,
  type ReportRow,
  type SqlExecutor,
  sqlStorage,
  type Storage,
} from '@tskit/core';
import { detectDialect, kyselyStorage } from '@tskit/kysely';
import {
  CamelCasePlugin,
  DummyDriver,
  Kysely,
  PGliteAdapter,
  PostgresDialect,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { type AnyDb, freshSchema, PG_URL, pgDb, sqliteDb } from './storages.js';

const dir = mkdtempSync(join(tmpdir(), 'tskit-adapter-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

interface Made {
  storage: Storage;
  db?: AnyDb;
  /** Opens another storage on the same database (and schema). */
  another?: () => Promise<Storage>;
}

const factories: [string, () => Promise<Made>][] = [
  ['memory', async () => ({ storage: memoryStorage() })],
  [
    'sqlite',
    async () => {
      const db = sqliteDb(join(dir, `db${++files}.sqlite`), [new CamelCasePlugin()]);
      const storage = kyselyStorage(db);
      await storage.migrate();
      return { storage, db };
    },
  ],
  ...(PG_URL
    ? [
        [
          'postgres',
          async () => {
            const schema = freshSchema();
            const db = await pgDb([new CamelCasePlugin()]);
            const storage = kyselyStorage(db, { schema });
            await storage.migrate();
            return { storage, db, another: async () => kyselyStorage(await pgDb(), { schema }) };
          },
        ] as [string, () => Promise<Made>],
      ]
    : []),
];

let n = 0;
const enforcement = (o: Partial<EnforcementRow> = {}): EnforcementRow => ({
  id: `enf_${++n}`,
  ref: 'post:1',
  effect: 'remove',
  coopActionId: null,
  policies: [],
  decidedBy: 'moderator',
  actor: null,
  reason: null,
  subject: null,
  state: null,
  appealable: false,
  banked: null,
  eventHashes: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  reversedAt: null,
  seq: n,
  reversedSeq: null,
  ...o,
});
const notification = (o: Partial<NotificationRow> = {}): NotificationRow => ({
  id: `ntf_${++n}`,
  seq: n,
  userId: 'u',
  kind: 'k',
  message: 'm',
  link: null,
  ref: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  readAt: null,
  ...o,
});
const report = (o: Partial<ReportRow> = {}): ReportRow => ({
  id: `rep_${++n}`,
  reporter: 'u',
  target: 'post:1',
  policy: 'spam',
  details: '',
  status: 'pending',
  coopReportId: null,
  resolution: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  resolvedAt: null,
  payload: {},
  nextAttemptAt: 0,
  claimedUntil: null,
  attempts: 0,
  lastError: null,
  ...o,
});
const appealRow = { enforcementId: 'enf_1', userId: 'u', reason: 'r', status: 'pending' as const, createdAt: 'now', decidedAt: null, payload: {}, coopAppealId: null, nextAttemptAt: 0, claimedUntil: null, attempts: 0, lastError: null };
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const barrier = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

describe.each(factories)('storage on %s', (name, make) => {
  const isSql = name !== 'memory';
  const isPg = name === 'postgres';

  describe('queries', () => {
    it('supports every Cond form', async () => {
      const { storage } = await make();
      for (const [seq, readAt] of [
        [1, null],
        [2, '2026-01-02T00:00:00.000Z'],
        [3, '2026-01-03T00:00:00.000Z'],
      ] as const) {
        await storage.insert('notifications', notification({ id: `n${seq}`, seq, readAt }));
      }
      const q = async (where: Parameters<typeof storage.find<'notifications'>>[1]) => ids(await storage.find('notifications', where, { orderBy: 'seq' }));
      expect(await q({ seq: 2 })).toEqual(['n2']);
      expect(await q({ readAt: null })).toEqual(['n1']);
      expect(await q({ seq: { lt: 2 } })).toEqual(['n1']);
      expect(await q({ seq: { lte: 2 } })).toEqual(['n1', 'n2']);
      expect(await q({ seq: { gt: 2 } })).toEqual(['n3']);
      expect(await q({ seq: { gte: 2 } })).toEqual(['n2', 'n3']);
      expect(await q({ seq: { in: [1, 3] } })).toEqual(['n1', 'n3']);
      expect(await q({ seq: { in: [] } })).toEqual([]);
      expect(await q({ seq: { gte: 2 }, readAt: { lt: '2026-01-03T00:00:00.000Z' } })).toEqual(['n2']);
      expect(await q({})).toEqual(['n1', 'n2', 'n3']);
      expect(await storage.count('notifications', { seq: { gt: 1 } })).toBe(2);
    });

    it('orders, limits and selects columns', async () => {
      const { storage } = await make();
      for (const seq of [2, 1, 3]) await storage.insert('notifications', notification({ id: `n${seq}`, seq }));
      expect(ids(await storage.find('notifications', {}, { orderBy: 'seq', desc: true, limit: 2 }))).toEqual(['n3', 'n2']);
      expect(await storage.find('notifications', { seq: 1 }, { columns: ['id', 'seq'] })).toEqual([{ id: 'n1', seq: 1 }]);
    });

    it('round-trips JSON, booleans, null and a seq above 2^32', async () => {
      const { storage } = await make();
      const payload = { items: [{ id: 'x', data: { n: 1, s: 'é', nested: [true, null] } }] };
      await storage.insert('reports', report({ id: 'r', payload }));
      expect((await storage.get('reports', 'r'))!.payload).toEqual(payload);
      await storage.insert('enforcements', enforcement({ id: 'a', appealable: true, seq: 2 ** 40 + 7, actor: null }));
      await storage.insert('enforcements', enforcement({ id: 'b', appealable: false }));
      expect(await storage.get('enforcements', 'a')).toMatchObject({ appealable: true, seq: 2 ** 40 + 7, actor: null });
      expect((await storage.get('enforcements', 'b'))!.appealable).toBe(false);
      expect(ids(await storage.find('enforcements', { appealable: true }))).toEqual(['a']);
      expect(ids(await storage.find('enforcements', { actor: { notNull: true } }))).toEqual([]);
    });

    it('keeps ids case-sensitive', async () => {
      const { storage } = await make();
      await storage.insert('notifications', notification({ id: 'abc', message: 'lower' }));
      await storage.insert('notifications', notification({ id: 'ABC', message: 'upper' }));
      expect((await storage.get('notifications', 'abc'))!.message).toBe('lower');
      expect(await storage.count('notifications', { id: 'Abc' })).toBe(0);
    });

    it('compares ISO timestamps as times', async () => {
      const { storage } = await make();
      await storage.insert('notifications', notification({ id: 'old', createdAt: '2025-12-31T23:59:59.999Z' }));
      await storage.insert('notifications', notification({ id: 'new', createdAt: '2026-01-01T00:00:00.000Z' }));
      expect(ids(await storage.find('notifications', { createdAt: { lt: '2026-01-01T00:00:00.000Z' } }))).toEqual(['old']);
    });

    it('update returns the changed ids; delete returns a count and deletes in batches', async () => {
      const { storage } = await make();
      for (let i = 0; i < 5; i++) await storage.insert('notifications', notification({ id: `n${i}`, userId: 'u1' }));
      expect((await storage.update('notifications', { userId: 'u1', readAt: null }, { readAt: 'now' })).sort()).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
      expect(await storage.update('notifications', { userId: 'u1', readAt: null }, { readAt: 'again' })).toEqual([]);
      await expect(storage.update('notifications', {}, { readAt: 'x' })).rejects.toThrow(/empty where/);
      expect(await storage.delete('notifications', { userId: 'u1' }, { limit: 2 })).toBe(2);
      expect(await storage.delete('notifications', { userId: 'u1' })).toBe(3);
      expect(await storage.delete('notifications', { userId: 'u1' })).toBe(0);
    });
  });

  describe('inserts', () => {
    it("onConflict 'nothing' on the open-report index: a resolved report doesn't block a new one", async () => {
      const { storage } = await make();
      expect(await storage.insert('reports', report({ id: 'r1' }), { onConflict: 'nothing' })).toBe(true);
      expect(await storage.insert('reports', report({ id: 'r2' }), { onConflict: 'nothing' })).toBe(false);
      await storage.update('reports', { id: 'r1' }, { status: 'submitted' });
      expect(await storage.insert('reports', report({ id: 'r3' }), { onConflict: 'nothing' })).toBe(false);
      await storage.update('reports', { id: 'r1' }, { status: 'resolved' });
      expect(await storage.insert('reports', report({ id: 'r4' }), { onConflict: 'nothing' })).toBe(true);
      expect(await storage.insert('reports', report({ id: 'r5', reporter: 'other' }), { onConflict: 'nothing' })).toBe(true);
    });

    it("onConflict 'nothing' on one appeal per enforcement", async () => {
      const { storage } = await make();
      expect(await storage.insert('appeals', { id: 'a1', ...appealRow }, { onConflict: 'nothing' })).toBe(true);
      expect(await storage.insert('appeals', { id: 'a2', ...appealRow }, { onConflict: 'nothing' })).toBe(false);
      await expect(storage.insert('appeals', { id: 'a3', ...appealRow })).rejects.toThrow();
    });
  });

  describe('transactions', () => {
    it('commits, rolls back, and rolls back to a savepoint', async () => {
      const { storage } = await make();
      await storage.transaction((t) => t.insert('notifications', notification({ id: 'kept' })));
      await expect(
        storage.transaction(async (t) => {
          await t.insert('notifications', notification({ id: 'gone' }));
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      await storage.transaction(async (t) => {
        await t.insert('notifications', notification({ id: 'outer' }));
        await expect(
          t.savepoint(async () => {
            await t.insert('notifications', notification({ id: 'inner' }));
            throw new Error('inner');
          }),
        ).rejects.toThrow('inner');
        expect(await t.get('notifications', 'inner')).toBeUndefined();
      });
      expect(ids(await storage.find('notifications', {}, { orderBy: 'id' }))).toEqual(['kept', 'outer']);
    });

    it("joins the library's own handle, and refuses a handle that isn't a transaction", async () => {
      const { storage, db } = await make();
      await storage.transaction(async (t) => {
        await storage.transaction((j) => j.insert('notifications', notification({ id: 'joined' })), { join: t.handle });
      });
      expect(await storage.get('notifications', 'joined')).toBeTruthy();
      await expect(storage.transaction(async () => 1, { join: db ?? {} })).rejects.toThrow(TypeError);
    });

    it.runIf(isSql)("joins the app's Transaction and ControlledTransaction, committing and rolling back with them", async () => {
      const { storage, db } = await make();
      await db!.transaction().execute((trx) => storage.transaction((t) => t.insert('notifications', notification({ id: 'tx' })), { join: trx }));
      await expect(
        db!.transaction().execute(async (trx) => {
          await storage.transaction((t) => t.insert('notifications', notification({ id: 'rolled' })), { join: trx });
          throw new Error('app rollback');
        }),
      ).rejects.toThrow('app rollback');
      const ctrx = await db!.startTransaction().execute();
      await storage.transaction((t) => t.insert('notifications', notification({ id: 'controlled' })), { join: ctrx });
      await ctrx.commit().execute();
      expect(ids(await storage.find('notifications', {}, { orderBy: 'id' }))).toEqual(['controlled', 'tx']);
    });

    it.runIf(isPg)('checks the isolation of a joined transaction', async () => {
      const { storage, db } = await make();
      const rc = ['read committed'] as const;
      await expect(
        db!.transaction().setIsolationLevel('serializable').execute((trx) => storage.transaction(async () => 1, { join: trx, isolation: rc })),
      ).rejects.toThrow(/SERIALIZABLE isolation can't be joined/);
      await expect(
        db!.transaction().setIsolationLevel('serializable').execute((trx) => storage.transaction(async () => 1, { join: trx, isolation: [...rc, 'serializable'] })),
      ).resolves.toBe(1);
      await expect(db!.transaction().execute((trx) => storage.transaction(async () => 2, { join: trx, isolation: rc }))).resolves.toBe(2);
    });
  });

  describe.runIf(isSql)('plugins', () => {
    it("hooks get the app's view (CamelCasePlugin) inside library transactions; library rows round-trip", async () => {
      const { storage, db } = await make();
      await sql`CREATE TABLE app_posts (post_id text, author_name text)`.execute(db!);
      await db!.insertInto('appPosts').values({ postId: 'p1', authorName: 'Ann' }).execute();
      const seen = await storage.transaction(async (t) => (t.handle as AnyDb).selectFrom('appPosts').selectAll().execute());
      expect(seen).toEqual([{ postId: 'p1', authorName: 'Ann' }]);
      await storage.insert('reports', report({ id: 'r1', coopReportId: 'c1', nextAttemptAt: 5 }));
      expect(await storage.get('reports', 'r1')).toMatchObject({ coopReportId: 'c1', nextAttemptAt: 5 });
      await storage.enqueueItem('post:p1', 7);
      expect(await storage.get('items', 'post:p1')).toMatchObject({ ref: 'post:p1', queuedGen: 1, nextAttemptAt: 7 });
    });
  });

  it.runIf(name === 'sqlite')("refuses a library transaction's handle once that transaction has ended", async () => {
    const { storage, db } = await make();
    await sql`CREATE TABLE app_log (msg text)`.execute(db!);
    let late!: AnyDb;
    await storage.transaction(async (t) => {
      late = t.handle as AnyDb;
      await sql`INSERT INTO app_log (msg) VALUES ('inside')`.execute(late);
    });
    // A hook that outlived its transaction (it timed out) would otherwise write in whatever holds the connection next.
    await expect(sql`INSERT INTO app_log (msg) VALUES ('late')`.execute(late)).rejects.toThrow("tskit's transaction has ended");
    await expect(late.selectFrom('app_log').selectAll().execute()).rejects.toThrow("tskit's transaction has ended");
    await db!.transaction().execute(async (tx) => {
      await expect(sql`INSERT INTO app_log (msg) VALUES ('late')`.execute(late)).rejects.toThrow("tskit's transaction has ended");
      await sql`INSERT INTO app_log (msg) VALUES ('app')`.execute(tx);
    });
    expect((await sql<{ msg: string }>`SELECT msg FROM app_log`.execute(db!)).rows.map((r) => r.msg)).toEqual(['inside', 'app']);
  });

  it.runIf(name === 'sqlite')('a scoped handle is refused once ended, while its transaction carries on', async () => {
    const { storage, db } = await make();
    await sql`CREATE TABLE app_log (msg text)`.execute(db!);
    await storage.transaction(async (t) => {
      const scoped = storage.scopeHandle!(t.handle);
      expect(scoped.handle).not.toBe(t.handle);
      await sql`INSERT INTO app_log (msg) VALUES ('hook')`.execute(scoped.handle as AnyDb);
      scoped.end();
      await expect(sql`INSERT INTO app_log (msg) VALUES ('late')`.execute(scoped.handle as AnyDb)).rejects.toThrow("tskit's transaction has ended");
      // A library call joined to it while it was live (a hook's ts.<method>(…, { tx }) still running) is refused too.
      const second = storage.scopeHandle!(t.handle);
      await expect(
        storage.transaction(
          async (j) => {
            second.end();
            await j.enqueueItem('post:late', 1);
          },
          { join: second.handle },
        ),
      ).rejects.toThrow("tskit's transaction has ended");
      expect(await t.get('items', 'post:late')).toBeUndefined();
      await sql`INSERT INTO app_log (msg) VALUES ('library')`.execute(t.handle as AnyDb);
    });
    expect((await sql<{ msg: string }>`SELECT msg FROM app_log`.execute(db!)).rows.map((r) => r.msg)).toEqual(['hook', 'library']);
    // An app's own transaction is passed through unscoped.
    await db!.transaction().execute(async (tx) => expect(storage.scopeHandle!(tx).handle).toBe(tx));
  });

  describe.runIf(isPg)('locks', () => {
    it('excludes, times out without leaving a setting behind, and keeps kinds apart', async () => {
      const { storage } = await make();
      const held = barrier();
      const taken = barrier();
      const first = storage.transaction(async (t) => {
        await t.lock('wh', 'post:1');
        taken.open();
        await held.p;
      });
      await taken.p;
      let second = false;
      const waiting = storage.transaction(async (t) => {
        await t.lock('wh', 'post:1');
        second = true;
      });
      // Another kind with the same key doesn't collide.
      await storage.transaction((t) => t.lock('ref', 'post:1'));
      await expect(storage.transaction((t) => t.lock('wh', 'post:1', { timeoutMs: 50 }), { retry: false })).rejects.toBeInstanceOf(LockTimeout);
      expect(second).toBe(false);
      held.open();
      await Promise.all([first, waiting]);
      expect(second).toBe(true);
      const settings = await storage.transaction(async (t) => (t.handle as AnyDb).executeQuery(sql`SHOW lock_timeout`.compile(t.handle as AnyDb)));
      expect(settings.rows).toEqual([{ lockTimeout: '0' }]);
    });
  });

  describe('delivery state', () => {
    it('enqueueItem: a new row is due now; an enqueue on a pending row keeps its backoff, on a done row resets it', async () => {
      const { storage } = await make();
      await storage.enqueueItem('post:1', 100);
      expect(await storage.get('items', 'post:1')).toMatchObject({ queuedGen: 1, doneGen: 0, nextAttemptAt: 100, attempts: 0, claimedUntil: null, updatedAt: new Date(100).toISOString() });
      await storage.claim('items', 'post:1', 100, 1000);
      await storage.update('items', { ref: 'post:1' }, { claimedUntil: null, nextAttemptAt: 600 });
      await storage.enqueueItem('post:1', 200);
      // Already pending: the backoff and attempts stay; the claim is never touched.
      expect(await storage.get('items', 'post:1')).toMatchObject({ queuedGen: 2, nextAttemptAt: 600, attempts: 1, updatedAt: new Date(200).toISOString() });
      await storage.recordItem('post:1', { doneGen: 2, rejectedAt: 'then' });
      await storage.enqueueItem('post:1', 300);
      expect(await storage.get('items', 'post:1')).toMatchObject({ queuedGen: 3, doneGen: 2, nextAttemptAt: 300, attempts: 0, rejectedAt: null });
    });

    it('recordItem: a resend of an unchanged version keeps sentSeq; doneGen only rises; every write sets updatedAt', async () => {
      const { storage } = await make();
      await storage.recordItem('post:1', { version: { hash: 'h1', seq: 10 } });
      const first = (await storage.get('items', 'post:1'))!;
      expect(first).toMatchObject({ sentVersion: 'h1', sentSeq: 10, queuedGen: 0, doneGen: 0, nextAttemptAt: 0, attempts: 0 });
      expect(first.updatedAt).toMatch(/^\d{4}-/);
      await storage.recordItem('post:1', { version: { hash: 'h1', seq: 20 } });
      expect(await storage.get('items', 'post:1')).toMatchObject({ sentVersion: 'h1', sentSeq: 10 });
      await storage.recordItem('post:1', { version: { hash: 'h2', seq: 30 } });
      expect(await storage.get('items', 'post:1')).toMatchObject({ sentVersion: 'h2', sentSeq: 30 });
      await storage.recordItem('post:1', { doneGen: 5, lastError: 'boom' });
      await storage.recordItem('post:1', { doneGen: 3 });
      expect(await storage.get('items', 'post:1')).toMatchObject({ doneGen: 5, lastError: 'boom', sentSeq: 30 });
      await storage.recordItem('post:1', { lastError: null });
      expect((await storage.get('items', 'post:1'))!.lastError).toBeNull();
    });

    it('pickDue and claim: the oldest due, unclaimed, pending row; a claim holds it until it expires', async () => {
      const { storage } = await make();
      await storage.enqueueItem('post:b', 50);
      await storage.enqueueItem('post:a', 40);
      await storage.enqueueItem('post:later', 500);
      await storage.recordItem('post:done', { doneGen: 0 });
      expect(await storage.pickDue('items', 100)).toBe('post:a');
      expect(await storage.claim('items', 'post:a', 100, 1000)).toMatchObject({ ref: 'post:a', claimedUntil: 1000, attempts: 1 });
      // Held: another sender's claim gets nothing, and the pick moves on.
      expect(await storage.claim('items', 'post:a', 100, 1100)).toBeUndefined();
      expect(await storage.pickDue('items', 100)).toBe('post:b');
      expect(await storage.claim('items', 'post:b', 100, 1000)).toBeTruthy();
      expect(await storage.pickDue('items', 100)).toBeUndefined();
      expect(await storage.claim('items', 'post:done', 100, 1000)).toBeUndefined();
      // Expired at 1000: claimable again.
      expect(await storage.pickDue('items', 1000)).toBe('post:a');
      expect(await storage.claim('items', 'post:a', 1000, 2000)).toMatchObject({ attempts: 2, claimedUntil: 2000 });
      // A finish conditional on an expired claim changes nothing.
      expect(await storage.update('items', { ref: 'post:a', claimedUntil: 1000 }, { claimedUntil: null })).toEqual([]);
      expect(await storage.update('items', { ref: 'post:a', claimedUntil: 2000 }, { claimedUntil: null, attempts: 0 })).toEqual(['post:a']);
    });

    it('reports and appeals are pending while their status is', async () => {
      const { storage } = await make();
      await storage.insert('reports', report({ id: 'r1', nextAttemptAt: 10 }));
      await storage.insert('reports', report({ id: 'r2', reporter: 'v', status: 'submitted' }));
      await storage.insert('appeals', { id: 'a1', ...appealRow, nextAttemptAt: 5 });
      expect(await storage.pickDue('reports', 5)).toBeUndefined();
      expect(await storage.pickDue('reports', 10)).toBe('r1');
      expect(await storage.pickDue('appeals', 10)).toBe('a1');
      await storage.update('reports', { id: 'r1' }, { status: 'failed' });
      expect(await storage.pickDue('reports', 10)).toBeUndefined();
      expect(await storage.claim('reports', 'r1', 10, 100)).toBeUndefined();
    });

    it('a report is not picked or claimed while another report on its target is claimed', async () => {
      const { storage } = await make();
      await storage.insert('reports', report({ id: 'r1', reporter: 'u', nextAttemptAt: 1 }));
      await storage.insert('reports', report({ id: 'r2', reporter: 'v', nextAttemptAt: 2 }));
      await storage.insert('reports', report({ id: 'r3', reporter: 'v', target: 'post:2', nextAttemptAt: 3 }));
      expect(await storage.claim('reports', 'r1', 10, 100)).toMatchObject({ id: 'r1' });
      expect(await storage.pickDue('reports', 10)).toBe('r3');
      expect(await storage.claim('reports', 'r2', 10, 100)).toBeUndefined();
      // Once the claim is finished, or has expired, the next report on the target goes.
      expect(await storage.claim('reports', 'r2', 100, 200)).toMatchObject({ id: 'r2' });
      await storage.update('reports', { id: 'r2' }, { claimedUntil: null, status: 'submitted' });
      await storage.update('reports', { id: 'r1' }, { claimedUntil: null });
      expect(await storage.pickDue('reports', 10)).toBe('r1');
    });
  });

  describe.runIf(isPg)('migrations (Postgres)', () => {
    it('concurrent migrate() on a fresh schema applies each migration once', async () => {
      const schema = freshSchema();
      const a = kyselyStorage(await pgDb(), { schema });
      const b = kyselyStorage(await pgDb(), { schema });
      const results = await Promise.all([a.migrate(), b.migrate()]);
      expect(results.flat()).toEqual(['0001_init']);
      expect(await a.missingMigrations()).toEqual([]);
    });

    it('missingMigrations on an empty schema; tables in the schema given', async () => {
      const schema = freshSchema();
      const db = await pgDb();
      const storage = kyselyStorage(db, { schema, tablePrefix: 'x_' });
      expect(await storage.missingMigrations()).toEqual(['0001_init']);
      await storage.migrate();
      const { rows } = await sql<{ t: string }>`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ${schema} ORDER BY 1`.execute(db);
      expect(rows.map((r) => r.t)).toContain('x_items');
      expect(rows.map((r) => r.t)).toContain('x_migrations');
    });

    it('refuses prototype tables', async () => {
      const schema = freshSchema();
      const db = await pgDb();
      await sql.raw(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.tskit_outbox (id text)`).execute(db);
      const storage = kyselyStorage(db, { schema });
      await expect(storage.missingMigrations()).rejects.toThrow(/prototype tskit tables/);
      await expect(storage.migrate()).rejects.toThrow(/prototype tskit tables/);
    });
  });
});

describe('migrations (SQLite)', () => {
  it('missingMigrations on an empty database, then migrate with a prefix', async () => {
    const db = sqliteDb();
    const storage = kyselyStorage(db, { tablePrefix: 'app_ts_' });
    expect(await storage.missingMigrations()).toEqual(['0001_init']);
    expect(await storage.migrate()).toEqual(['0001_init']);
    expect(await storage.migrate()).toEqual([]);
    const { rows } = await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'app_ts_%' ORDER BY name`.execute(db);
    expect(rows.map((r) => r.name)).toEqual(['app_ts_appeals', 'app_ts_enforcements', 'app_ts_items', 'app_ts_migrations', 'app_ts_notifications', 'app_ts_reports', 'app_ts_webhook_events']);
  });

  it('refuses prototype tables', async () => {
    const db = sqliteDb();
    await sql`CREATE TABLE tskit_outbox (id TEXT)`.execute(db);
    const storage = kyselyStorage(db);
    await expect(storage.missingMigrations()).rejects.toThrow('prototype tskit tables found: drop the tskit_* tables or use a new database file');
    await expect(storage.migrate()).rejects.toThrow(/prototype tskit tables/);
  });

  it('a schema is refused on SQLite', () => {
    expect(() => kyselyStorage(sqliteDb(), { schema: 'x' })).toThrow(/schema/);
  });

  it('dropColumn drops the indexes on the column first', () => {
    const migrations = [
      { id: '0001', steps: [createTable('things', { id: 'text', a: 'text?', b: 'text?' }), createIndex('things', ['a', 'b'])] },
      { id: '0002', steps: [dropColumn('things', 'a')] },
    ];
    const db = new DatabaseSync(':memory:');
    for (const s of preambleSql({ dialect: 'sqlite' })) db.exec(s);
    for (const m of compileMigrations({ dialect: 'sqlite' }, migrations)) for (const s of m.sql) db.exec(s);
    const cols = (db.prepare(`SELECT name FROM pragma_table_info('tskit_things')`).all() as { name: string }[]).map((r) => r.name);
    expect(cols).toEqual(['id', 'b']);
    db.close();
  });
});

describe('migrations sql', () => {
  it('matches the snapshot per dialect', async () => {
    await expect(migrationsSql({ dialect: 'postgres' })).toMatchFileSnapshot('__snapshots__/migrations.postgres.sql');
    await expect(migrationsSql({ dialect: 'sqlite' })).toMatchFileSnapshot('__snapshots__/migrations.sqlite.sql');
  });

  it('--since prints only later migrations; --schema qualifies names', () => {
    expect(migrationsSql({ dialect: 'postgres', since: MIGRATIONS.at(-1)!.id })).not.toContain('tskit_items');
    expect(migrationsSql({ dialect: 'postgres', schema: 'tskit', tablePrefix: 'p_' })).toContain('"tskit"."p_items"');
  });

  it('--out: one file per migration, each creating the migrations table and ending with its id', () => {
    const files = migrationFiles({ dialect: 'sqlite' });
    expect(files.map((f) => f.name)).toEqual(['tskit_0001_init.sql']);
    expect(files[0]!.sql).toContain('CREATE TABLE IF NOT EXISTS "tskit_migrations"');
    expect(files[0]!.sql.trimEnd().split('\n').at(-1)).toMatch(/^INSERT INTO "tskit_migrations" \(id, applied_at\) VALUES \('0001_init'/);
    const db = new DatabaseSync(':memory:');
    db.exec(files[0]!.sql);
    expect((db.prepare(`SELECT id FROM tskit_migrations`).all() as { id: string }[]).map((r) => r.id)).toEqual(['0001_init']);
    db.close();
    expect(migrationFiles({ dialect: 'postgres', since: '0001_init' })).toEqual([]);
  });
});

describe('library transactions on Postgres (fake executor)', () => {
  const fake = (fail: (attempt: number) => unknown): SqlExecutor & { attempts: number } => {
    const ex = {
      attempts: 0,
      dialect: 'postgres' as const,
      multipleConnections: true,
      query: async () => [],
      async transaction<R>(fn: (tx: unknown) => Promise<R>): Promise<R> {
        ex.attempts++;
        const e = fail(ex.attempts);
        if (e) throw e;
        return fn({});
      },
      isTransaction: (h: unknown): h is unknown => false,
      isRetryable: (e: unknown) => ['40001', '40P01'].includes(String((e as { code?: string }).code)),
    };
    return ex;
  };

  it('retries 40001 and 40P01, 3 attempts in total, and surfaces the third failure', async () => {
    const ex = fake((a) => Object.assign(new Error(`attempt ${a}`), { code: a % 2 ? '40001' : '40P01' }));
    await expect(sqlStorage(ex).transaction(async () => 1)).rejects.toThrow('attempt 3');
    expect(ex.attempts).toBe(3);
  });

  it('succeeds on a retry, and does not retry other errors or with retry: false', async () => {
    const ok = fake((a) => (a < 2 ? Object.assign(new Error('x'), { code: '40001' }) : null));
    await expect(sqlStorage(ok).transaction(async () => 'done')).resolves.toBe('done');
    expect(ok.attempts).toBe(2);
    const other = fake(() => Object.assign(new Error('unique'), { code: '23505' }));
    await expect(sqlStorage(other).transaction(async () => 1)).rejects.toThrow('unique');
    expect(other.attempts).toBe(1);
    const noRetry = fake(() => Object.assign(new Error('x'), { code: '40001' }));
    await expect(sqlStorage(noRetry).transaction(async () => 1, { retry: false })).rejects.toThrow();
    expect(noRetry.attempts).toBe(1);
  });
});

describe('dialect detection', () => {
  it('reads the adapter through getExecutor()', async () => {
    expect(detectDialect(sqliteDb())).toBe('sqlite');
    const pg = (await import('pg')).default;
    const db = new Kysely({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' }) }) });
    expect(detectDialect(db)).toBe('postgres');
    expect(kyselyStorage(db).dialect).toBe('postgres');
    await db.destroy();
  });

  it('rejects PGlite: it has one connection', () => {
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PGliteAdapter(),
        createDriver: () => new DummyDriver(),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (k) => new PostgresIntrospector(k),
      },
    });
    expect(() => kyselyStorage(db)).toThrow(/needs a Postgres pool/);
  });
});
