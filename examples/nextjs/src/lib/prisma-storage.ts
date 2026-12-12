import { type SqlExecutor, sqlStorage } from '@tskit/core';

import type { Prisma, PrismaClient } from '@/generated/prisma/client';

export type Tx = Prisma.TransactionClient;

/**
 * Interactive transactions of the app's own (`prisma.$transaction(async (tx) => ...)`) and of this
 * executor: Prisma's transaction client is the client without `$connect` and the other methods of
 * its `ITXClientDenyList`.
 */
export const isPrismaTx = (h: unknown): h is Tx =>
  typeof h === 'object' && h !== null && typeof (h as Tx).$queryRawUnsafe === 'function' && typeof (h as { $connect?: unknown }).$connect !== 'function';

/**
 * tskit's storage through Prisma's raw queries, so `{ tx }` joins the app's interactive
 * transactions. The tables live in their own Postgres schema, which Prisma Migrate doesn't manage.
 */
export function prismaStorage(prisma: PrismaClient, opts: { schema?: string } = {}) {
  const executor: SqlExecutor<Tx> = {
    dialect: 'postgres',
    multipleConnections: true,
    query: (sql, params, o = {}) => (o.tx ?? prisma).$queryRawUnsafe<Record<string, unknown>[]>(sql, ...params),
    // A webhook's dispatch transaction may run banking and effects for up to 60 s (`webhooks.dispatchMs`).
    transaction: (fn) => prisma.$transaction(fn, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 90_000 }),
    isTransaction: isPrismaTx,
    async isolationOf(tx) {
      const [row] = await tx.$queryRawUnsafe<{ transaction_isolation: string }[]>('SHOW transaction_isolation');
      return row.transaction_isolation;
    },
    // Serialization failures and deadlocks: P2034 from model queries, the Postgres code from raw ones.
    isRetryable: (e) => {
      const err = e as { code?: string; meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } } | null;
      return err?.code === 'P2034' || ['40001', '40P01'].includes(String(err?.meta?.driverAdapterError?.cause?.originalCode));
    },
  };
  return sqlStorage(executor, { schema: opts.schema ?? 'tskit' });
}
