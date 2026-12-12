import { randomBytes } from 'node:crypto';

import { type SqlExecutor, sqlStorage } from '@tskit/core';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { PG_URL, pgUrl } from '../../kysely/test/storages.js';

// Prisma's $queryRaw can't deserialize these result column types.
const UNREADABLE_OIDS = new Map([
  [2278, 'void'],
  [2205, 'regclass'],
]);

/** A raw pg executor that, like Prisma's $queryRaw, fails on result columns of those types. */
function strictExecutor(pool: pg.Pool): SqlExecutor<pg.PoolClient> {
  const handles = new WeakSet<object>();
  const query = async (client: pg.Pool | pg.PoolClient, text: string, params: unknown[] = []) => {
    const result = await client.query(text, params);
    for (const f of result.fields ?? []) {
      const type = UNREADABLE_OIDS.get(f.dataTypeID);
      if (type) throw new Error(`can't deserialize column ${f.name} of type ${type}`);
    }
    return result.rows as Record<string, unknown>[];
  };
  return {
    dialect: 'postgres',
    multipleConnections: true,
    query: (text, params, o = {}) => query(o.tx ?? pool, text, params),
    async transaction(fn) {
      const client = await pool.connect();
      handles.add(client);
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        handles.delete(client);
        client.release();
      }
    },
    isTransaction: (h): h is pg.PoolClient => typeof h === 'object' && h !== null && handles.has(h),
    isolationOf: async (tx) => String((await query(tx, 'SHOW transaction_isolation'))[0]?.transaction_isolation),
    isRetryable: (e) => ['40001', '40P01'].includes(String((e as { code?: unknown } | null)?.code)),
  };
}

describe.skipIf(!PG_URL)('sqlStorage on Postgres through an executor that reads only common column types', () => {
  const pools: pg.Pool[] = [];
  afterAll(() => Promise.all(pools.splice(0).map((p) => p.end())));

  it('migrates, reports missing migrations and takes advisory locks', async () => {
    const pool = new pg.Pool({ connectionString: await pgUrl(), max: 4, idleTimeoutMillis: 200, allowExitOnIdle: true });
    pools.push(pool);
    const storage = sqlStorage(strictExecutor(pool), { schema: `s_${randomBytes(5).toString('hex')}` });

    expect((await storage.missingMigrations()).length).toBeGreaterThan(0);
    expect((await storage.migrate()).length).toBeGreaterThan(0);
    expect(await storage.missingMigrations()).toEqual([]);
    await expect(storage.transaction((tx) => tx.lock('ref', 'post:p_1'))).resolves.toBeUndefined();
  });
});
