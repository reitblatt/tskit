// tskit's storage on the app's Drizzle database: `sqlStorage` runs its SQL through Drizzle, so a
// Drizzle transaction handle (`db.transaction(async (tx) => ...)`) is what `{ tx }` joins, and the
// library's own transactions hand loaders and hooks a Drizzle `tx` too.
import { sqlStorage, type SqlExecutor } from '@tskit/core';
import { type SQL, sql } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';

import type { Db, Tx } from '../../database/db';

/** tskit's `$n` SQL as Drizzle SQL: the text as is, each placeholder a bound parameter. */
const toSql = (text: string, params: unknown[]): SQL =>
  sql.join(text.split(/\$(\d+)/).map((part, i) => (i % 2 ? sql.param(params[Number(part) - 1]) : sql.raw(part))));

/** Drizzle wraps driver errors in DrizzleQueryError; the Postgres error code is on its cause. */
const pgCode = (e: unknown) => (e as { code?: string })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;

export function drizzleStorage(db: Db) {
  const executor: SqlExecutor<Tx> = {
    dialect: 'postgres',
    multipleConnections: true,
    query: async (text, params, { tx } = {}) => (await (tx ?? db).execute(toSql(text, params))).rows,
    transaction: (fn) => db.transaction(fn, { isolationLevel: 'read committed' }),
    isTransaction: (handle): handle is Tx => handle instanceof PgTransaction,
    isolationOf: async (tx) => String((await tx.execute(sql`SHOW transaction_isolation`)).rows[0].transaction_isolation),
    isRetryable: (e) => ['40001', '40P01'].includes(pgCode(e) ?? ''),
  };
  return sqlStorage(executor);
}
