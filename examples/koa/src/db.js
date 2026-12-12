// The app's database: Knex on tskit_koa, its migrations (./migrations), and tskit's storage
// executor over the same Knex pool so `{ tx }` joins a Knex transaction.
import { fileURLToPath } from 'node:url';

import knex from 'knex';
import pg from 'pg';

/** Creates the database named in `url` if the server doesn't have it yet. */
export async function ensureDatabase(url) {
  const name = new URL(url).pathname.slice(1);
  const admin = new pg.Client({
    connectionString: Object.assign(new URL(url), {
      pathname: '/postgres',
    }).toString(),
  });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) await admin.query(`CREATE DATABASE "${name.replace(/"/g, '""')}"`);
  } finally {
    await admin.end();
  }
}

export function openDb(url) {
  return knex({
    client: 'pg',
    connection: url,
    pool: { min: 0, max: 10 },
    migrations: {
      directory: fileURLToPath(new URL('../migrations', import.meta.url)),
      loadExtensions: ['.js'],
    },
  });
}

/**
 * `sqlStorage`'s executor on Knex: tskit's SQL (with `?` placeholders, which `knex.raw` binds) runs
 * on the app's pool or on the Knex transaction passed as `{ tx }`.
 */
export const knexExecutor = (db) => ({
  dialect: 'postgres',
  placeholders: 'question',
  multipleConnections: true,
  query: async (text, params, { tx } = {}) => (await (tx ?? db).raw(text, params)).rows,
  transaction: (fn) =>
    db.transaction(async (trx) => {
      await trx.raw('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      return fn(trx);
    }),
  isTransaction: (handle) => handle?.isTransaction === true && !handle.isCompleted(),
  isolationOf: async (trx) => (await trx.raw('SHOW transaction_isolation')).rows[0].transaction_isolation,
  isRetryable: (e) => ['40001', '40P01'].includes(e?.code),
});
