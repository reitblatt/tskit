import type { Database } from '@adonisjs/lucid/database'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { type SqlExecutor, sqlStorage } from '@tskit/core'

/**
 * tskit's storage on Lucid's Postgres connection. Library SQL runs through Lucid's raw queries,
 * and a Lucid transaction is a `{ tx }` tskit joins; hooks get it back as `{ tx }`.
 */
export function lucidStorage(db: Database) {
  const executor: SqlExecutor<TransactionClientContract> = {
    dialect: 'postgres',
    // Knex binds `?` and turns it into `$n`.
    placeholders: 'question',
    multipleConnections: true,
    async query(sql, params, { tx } = {}) {
      const result = await (tx ?? db).rawQuery(sql, params as never[])
      return result.rows
    },
    transaction: (fn) => db.transaction(fn, { isolationLevel: 'read committed' }),
    isTransaction: (h): h is TransactionClientContract =>
      typeof h === 'object' && h !== null && (h as TransactionClientContract).isTransaction === true && 'knexClient' in h,
    async isolationOf(tx) {
      const { rows } = await tx.rawQuery('SHOW transaction_isolation')
      return rows[0].transaction_isolation
    },
    isRetryable: (e) => ['40001', '40P01'].includes(String((e as { code?: unknown } | null)?.code)),
  }
  return sqlStorage(executor)
}
