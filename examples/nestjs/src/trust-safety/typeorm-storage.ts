import { type SqlExecutor, sqlStorage, type Storage } from '@tskit/core';
import { type DataSource, EntityManager, type QueryRunner } from 'typeorm';

/**
 * tskit storage on the app's TypeORM DataSource (Postgres). A transaction handle is an
 * EntityManager from `dataSource.transaction()`, so `{ tx }` joins the app's transaction and hooks
 * get a manager they can query through.
 */
export function typeormStorage(dataSource: DataSource): Storage<EntityManager> {
  // Structured results: TypeORM's plain `query()` answers UPDATE and DELETE with [rows, count].
  const run = async (qr: QueryRunner, sql: string, params: unknown[]) => ((await qr.query(sql, params, true)).records ?? []) as Record<string, unknown>[];

  const executor: SqlExecutor<EntityManager> = {
    dialect: 'postgres',
    multipleConnections: true,
    async query(sql, params, opts = {}) {
      if (opts.tx) return run(opts.tx.queryRunner!, sql, params);
      const qr = dataSource.createQueryRunner();
      try {
        return await run(qr, sql, params);
      } finally {
        await qr.release();
      }
    },
    transaction: (fn) => dataSource.transaction('READ COMMITTED', fn),
    isTransaction: (h): h is EntityManager => h instanceof EntityManager && Boolean(h.queryRunner?.isTransactionActive),
    isolationOf: async (tx) => String((await run(tx.queryRunner!, 'SHOW transaction_isolation', []))[0].transaction_isolation),
    isRetryable: (e) => {
      const err = e as { code?: unknown; driverError?: { code?: unknown } } | null;
      return ['40001', '40P01'].includes(String(err?.driverError?.code ?? err?.code));
    },
  };
  return sqlStorage(executor);
}
