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
  type NotificationRow,
  type OutboxRow,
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
const outboxRow = (o: Partial<OutboxRow> = {}): Omit<OutboxRow, 'pos'> => ({
  id: `ob_${++n}`,
  seq: n,
  kind: 'item',
  orderKey: 'k',
  refId: null,
  payload: {},
  status: 'pending',
  attempts: 0,
  nextAttemptAt: 0,
  leaseUntil: 0,
  claimToken: null,
  lastError: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  deliveredAt: null,
  byEffect: false,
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
  ...o,
});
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
      await storage.insert('outbox', outboxRow({ id: 'a', payload, byEffect: true, seq: 2 ** 40 + 7, refId: null }));
      await storage.insert('outbox', outboxRow({ id: 'b', byEffect: false }));
      expect(await storage.get('outbox', 'a')).toMatchObject({ payload, byEffect: true, seq: 2 ** 40 + 7, refId: null });
      expect((await storage.get('outbox', 'b'))!.byEffect).toBe(false);
      expect(ids(await storage.find('outbox', { byEffect: true }))).toEqual(['a']);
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
      const appeal = { enforcementId: 'enf_1', userId: 'u', reason: 'r', status: 'pending' as const, createdAt: 'now', decidedAt: null };
      expect(await storage.insert('appeals', { id: 'a1', ...appeal }, { onConflict: 'nothing' })).toBe(true);
      expect(await storage.insert('appeals', { id: 'a2', ...appeal }, { onConflict: 'nothing' })).toBe(false);
      await expect(storage.insert('appeals', { id: 'a3', ...appeal })).rejects.toThrow();
    });

    it('assigns outbox pos in insert order', async () => {
      const { storage } = await make();
      for (const id of ['x', 'y', 'z']) await storage.insert('outbox', outboxRow({ id }));
      const rows = await storage.find('outbox', {}, { orderBy: 'pos' });
      expect(ids(rows)).toEqual(['x', 'y', 'z']);
      expect(rows[0]!.pos).toBeLessThan(rows[1]!.pos);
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
      await storage.insert('outbox', outboxRow({ id: 'o1', orderKey: 'item:post:p1', claimToken: 'tok' }));
      expect(await storage.get('outbox', 'o1')).toMatchObject({ orderKey: 'item:post:p1', claimToken: 'tok' });
    });
  });

  describe.runIf(isPg)('locks', () => {
    it('excludes, times out without leaving a setting behind, and keeps kinds apart', async () => {
      const { storage } = await make();
      const held = barrier();
      const taken = barrier();
      const first = storage.transaction(async (t) => {
        await t.lock('item', 'post:1');
        taken.open();
        await held.p;
      });
      await taken.p;
      let second = false;
      const waiting = storage.transaction(async (t) => {
        await t.lock('item', 'post:1');
        second = true;
      });
      // Another kind with the same key doesn't collide.
      await storage.transaction((t) => t.lock('ref', 'post:1'));
      await expect(storage.transaction((t) => t.lock('item', 'post:1', { timeoutMs: 50 }), { retry: false })).rejects.toBeInstanceOf(LockTimeout);
      expect(second).toBe(false);
      held.open();
      await Promise.all([first, waiting]);
      expect(second).toBe(true);
      const settings = await storage.transaction(async (t) => (t.handle as AnyDb).executeQuery(sql`SHOW lock_timeout`.compile(t.handle as AnyDb)));
      expect(settings.rows).toEqual([{ lockTimeout: '0' }]);
    });
  });

  describe('outbox heads', () => {
    it('selects the first pending row of each key by pos, due and not leased', async () => {
      const { storage } = await make();
      await storage.insert('outbox', outboxRow({ id: 'a1', orderKey: 'a' }));
      await storage.insert('outbox', outboxRow({ id: 'a2', orderKey: 'a' }));
      await storage.insert('outbox', outboxRow({ id: 'b1', orderKey: 'b', nextAttemptAt: 500 }));
      await storage.insert('outbox', outboxRow({ id: 'c1', orderKey: 'c', leaseUntil: 500 }));
      await storage.insert('outbox', outboxRow({ id: 'd0', orderKey: 'd', status: 'done' }));
      await storage.insert('outbox', outboxRow({ id: 'd1', orderKey: 'd' }));
      expect(ids(await storage.dueOutboxHeads(100, 10))).toEqual(['a1', 'd1']);
      expect(ids(await storage.dueOutboxHeads(1000, 10))).toEqual(['a1', 'b1', 'c1', 'd1']);
      expect(ids(await storage.dueOutboxHeads(1000, 2))).toEqual(['a1', 'b1']);
      expect(ids(await storage.dueOutboxHeads(1000, 10, 'd'))).toEqual(['d1']);
      await storage.update('outbox', { id: 'a1' }, { status: 'done' });
      expect(ids(await storage.dueOutboxHeads(100, 10, 'a'))).toEqual(['a2']);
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
      expect(rows.map((r) => r.t)).toContain('x_outbox');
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
    expect(rows.map((r) => r.name)).toEqual(['app_ts_appeals', 'app_ts_enforcements', 'app_ts_migrations', 'app_ts_notifications', 'app_ts_outbox', 'app_ts_reports', 'app_ts_webhook_events']);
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
    expect(migrationsSql({ dialect: 'postgres', since: MIGRATIONS.at(-1)!.id })).not.toContain('tskit_outbox');
    expect(migrationsSql({ dialect: 'postgres', schema: 'tskit', tablePrefix: 'p_' })).toContain('"tskit"."p_outbox"');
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
