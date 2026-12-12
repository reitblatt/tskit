import { existsSync } from 'node:fs';

import { databaseUrl } from '@tskit-examples/shared/frameworks';
import { defineConfig } from 'prisma/config';

// Next.js loads .env for the app; the Prisma CLI reads it here. Real environment variables win.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DATABASE_URL ?? databaseUrl('nextjs') },
});
