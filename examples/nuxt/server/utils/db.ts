// The app's database: Prisma Client on Postgres (tskit_nuxt) through the node-postgres driver
// adapter, and the executor tskit's sqlStorage runs its SQL through.
import { PrismaPg } from '@prisma/adapter-pg';
import { databaseUrl } from '@tskit-examples/shared/frameworks';
import type { SqlExecutor } from '@tskit/core';

import { Prisma, PrismaClient } from '../generated/prisma/client';

export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? databaseUrl('nuxt'), max: 10 }),
});

/** The client an interactive transaction (`prisma.$transaction(async (tx) => …)`) hands its callback. */
export type Tx = Prisma.TransactionClient;

/** Postgres error code of a raw query's failure, through Prisma's error wrapping. */
function pgCode(e: unknown): string | undefined {
  const err = e as { code?: string; meta?: { driverAdapterError?: { cause?: { originalCode?: string } } }; cause?: { originalCode?: string } } | null;
  return err?.meta?.driverAdapterError?.cause?.originalCode ?? err?.cause?.originalCode ?? err?.code;
}

/**
 * tskit's storage on Prisma: its SQL runs through `$queryRawUnsafe`, on the transaction client when
 * tskit gets `{ tx }`, so `ts.enqueueSync(ref, { tx })` commits or rolls back with the app's write.
 */
export function prismaExecutor(db: PrismaClient): SqlExecutor<Tx> {
  return {
    dialect: 'postgres',
    multipleConnections: true,
    query: (sql, params, o = {}) => (o.tx ?? db).$queryRawUnsafe<Record<string, unknown>[]>(sql, ...params),
    // A webhook's dispatch transaction, lock wait included, may run banking and effects for up to
    // 60 s (`webhooks.dispatchMs`): well past Prisma's 5 s default.
    transaction: (fn) => db.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 90_000 }),
    // A transaction client lacks the root client's connection methods (Prisma.TransactionClient
    // omits $connect, $disconnect, $on, $use and $extends).
    isTransaction: (h): h is Tx => typeof h === 'object' && h !== null && typeof (h as Tx).$queryRawUnsafe === 'function' && !('$connect' in h),
    isolationOf: async (tx) => String((await tx.$queryRawUnsafe<{ transaction_isolation: string }[]>('SHOW transaction_isolation'))[0]?.transaction_isolation),
    isRetryable: (e) => ['40001', '40P01', 'P2034'].includes(pgCode(e) ?? ''),
  };
}
