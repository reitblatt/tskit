// The app's settings, from the environment (and .env, loaded by `node --env-file-if-exists`).
import { resolve } from 'node:path';

import { requireSecret } from '@tskit-examples/shared/app';
import { databaseUrl, framework } from '@tskit-examples/shared/frameworks';

const port = Number(process.env.PORT ?? framework('nestjs').port);
const appUrl = (process.env.APP_URL ?? `http://localhost:${port}`).replace(/\/$/, '');

function secret(name: string): string {
  try {
    return requireSecret(name);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

export const env = {
  port,
  appUrl,
  databaseUrl: process.env.DATABASE_URL ?? databaseUrl('nestjs'),
  dataDir: resolve(process.env.DATA_DIR ?? '.data'),
  // HMA runs in Docker and fetches media too: on a dev box this is the Docker bridge address.
  mediaBaseUrl: process.env.MEDIA_BASE_URL ?? appUrl,
  sessionSecret: secret('SESSION_SECRET'),
  mediaUrlSecret: secret('MEDIA_URL_SECRET'),
  // RUN_WORKER=0: a web-only process; another process runs the BullMQ worker and tskit's poller.
  worker: process.env.RUN_WORKER !== '0',
  debugRoutes: process.env.ENABLE_DEBUG_ROUTES === '1',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  redisPrefix: process.env.REDIS_PREFIX ?? 'tskit-nestjs',
};
