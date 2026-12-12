import { existsSync } from 'node:fs';

import { databaseUrl } from '@tskit-examples/shared/frameworks';
import { defineConfig } from 'prisma/config';

// The Prisma CLI reads .env here, as the server does (`node --env-file-if-exists`). Real
// environment variables win.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DATABASE_URL ?? databaseUrl('nuxt') },
});
