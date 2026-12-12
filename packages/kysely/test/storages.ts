// Storages the ported behaviour tests and the adapter suite run on: memory, Kysely + node:sqlite,
// and Kysely + pg when TSKIT_TEST_PG_URL is set (`pnpm test:pg`).
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { memoryStorage, type Storage } from '@tskit/core';
import { kyselyStorage, type KyselyStorageOptions, nodeSqlite } from '@tskit/kysely';
import { CompiledQuery, type KyselyPlugin, Kysely, PostgresDialect, SqliteDialect } from 'kysely';
import { afterAll } from 'vitest';

export const PG_URL = process.env.TSKIT_TEST_PG_URL;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests use untyped tables
export type AnyDb = Kysely<any>;

const open: AnyDb[] = [];
let pgDatabase: Promise<string> | undefined;
let adminDb: AnyDb | undefined;
const pgDatabaseName = `tskit_test_${randomBytes(4).toString('hex')}`;

afterAll(async () => {
  await Promise.all(open.splice(0).map((db) => db.destroy()));
  if (adminDb && pgDatabase) {
    // Pools have closed their connections, but a backend can still be exiting: FORCE would kill it
    // and its client, already ending, reports the FATAL 57P01 as an uncaught error. Wait for them.
    for (let i = 0; i < 100; i++) {
      const { rows } = await adminDb.executeQuery<{ n: string }>(
        CompiledQuery.raw('SELECT count(*) AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [pgDatabaseName]),
      );
      if (Number(rows[0]?.n) === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await adminDb.executeQuery(CompiledQuery.raw(`DROP DATABASE IF EXISTS ${pgDatabaseName} WITH (FORCE)`));
    await adminDb.destroy();
  }
});

async function pgModule() {
  return (await import('pg')).default;
}

/** A fresh `tskit_test_<random>` database for this test file, on the server TSKIT_TEST_PG_URL names. */
export function pgUrl(): Promise<string> {
  pgDatabase ??= (async () => {
    const pg = await pgModule();
    adminDb = new Kysely({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: PG_URL, max: 2 }) }) });
    await adminDb.executeQuery(CompiledQuery.raw(`CREATE DATABASE ${pgDatabaseName}`));
    const url = new URL(PG_URL!);
    url.pathname = `/${pgDatabaseName}`;
    return url.toString();
  })();
  return pgDatabase;
}

export function sqliteDb(path = ':memory:', plugins: KyselyPlugin[] = []): AnyDb {
  const db = new Kysely({ dialect: new SqliteDialect({ database: nodeSqlite(new DatabaseSync(path)) }), plugins });
  open.push(db);
  return db;
}

/**
 * A pool on this file's test database. Pools live until the file's afterAll, so they stay small and
 * close idle connections quickly: test files run in parallel against one server's max_connections.
 * At least 6: a dispatch needs webhooks.maxConcurrent (4) + 2 (design-storage.md §2), and pg.Pool
 * waits rather than fails when it runs out.
 */
export async function pgDb(plugins: KyselyPlugin[] = [], max = 6): Promise<AnyDb> {
  const pg = await pgModule();
  const pool = new pg.Pool({ connectionString: await pgUrl(), max, idleTimeoutMillis: 200, allowExitOnIdle: true });
  const db = new Kysely({ dialect: new PostgresDialect({ pool }), plugins });
  open.push(db);
  return db;
}

/** A schema of its own per storage keeps Postgres tests apart in one database. */
export const freshSchema = () => `s_${randomBytes(5).toString('hex')}`;

export interface MadeStorage {
  storage: Storage;
  db?: AnyDb;
}
export type StorageFactory = (opts?: { waitMs?: number; plugins?: KyselyPlugin[] }) => Promise<MadeStorage>;

async function migrated(db: AnyDb, opts: KyselyStorageOptions): Promise<MadeStorage> {
  const storage = kyselyStorage(db, opts);
  await storage.migrate();
  return { storage, db };
}

export const storageFactories: [string, StorageFactory][] = [
  ['memory', async (o = {}) => ({ storage: memoryStorage({ waitMs: o.waitMs }) })],
  ['sqlite', async (o = {}) => migrated(sqliteDb(':memory:', o.plugins), { waitMs: o.waitMs })],
  ...(PG_URL ? [['postgres', async (o = {}) => migrated(await pgDb(o.plugins), { schema: freshSchema() })] as [string, StorageFactory]] : []),
];

/** Just the storage, for describe.each over the ported tests. */
export const storages: [string, (opts?: { waitMs?: number }) => Promise<Storage>][] = storageFactories.map(([name, f]) => [name, async (o) => (await f(o)).storage]);

/** Kysely's `sql` for tests outside this package (core can't resolve kysely itself). */
export { sql } from 'kysely';
