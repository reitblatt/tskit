import { databaseUrl } from '@tskit-examples/shared/frameworks';
import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '@/generated/prisma/client';

const g = globalThis as { prisma?: PrismaClient };

/** One client per process: Next.js bundles routes and instrumentation.ts separately, and dev reloads modules. */
export const prisma = (g.prisma ??= new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? databaseUrl('nextjs'), max: 10 }),
}));
