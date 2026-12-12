import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { requireSecret } from '@tskit-examples/shared/app';
import { databaseUrl, framework } from '@tskit-examples/shared/frameworks';
import { createMediaSigner } from '@tskit/media';

import { buildApp } from './app.js';
import { ensureDatabase } from './db.js';

const PORT = Number(process.env.PORT ?? framework('fastify').port);
const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL ?? databaseUrl('fastify');
const DATA_DIR = resolve(process.env.DATA_DIR ?? '.data');
let SESSION_SECRET, MEDIA_URL_SECRET;
try {
  SESSION_SECRET = requireSecret('SESSION_SECRET');
  MEDIA_URL_SECRET = requireSecret('MEDIA_URL_SECRET');
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const mediaDir = join(DATA_DIR, 'media');
mkdirSync(mediaDir, { recursive: true });
const media = {
  write: (file, bytes) => writeFileSync(join(mediaDir, file), bytes),
  read: (file) => readFileSync(join(mediaDir, file)),
  delete: (file) => rmSync(join(mediaDir, file), { force: true }),
};

await ensureDatabase(DATABASE_URL);
let app;
try {
  app = await buildApp({
    databaseUrl: DATABASE_URL,
    appUrl: APP_URL,
    sessionSecret: SESSION_SECRET,
    // HMA runs in Docker and fetches these too, so the base URL must be reachable from its
    // container (and from moderators' browsers), not `localhost`.
    signer: createMediaSigner({ secret: MEDIA_URL_SECRET, baseUrl: process.env.MEDIA_BASE_URL ?? APP_URL }),
    media,
    // RUN_WORKER=0: a web-only process; another process runs tskit's poller.
    worker: process.env.RUN_WORKER !== '0',
    debugRoutes: process.env.ENABLE_DEBUG_ROUTES === '1',
  });
  await app.ready();
} catch (e) {
  console.error(`${e.message}\nIf the Coop setup is missing, run \`pnpm provision\` first (see README).`);
  process.exit(1);
}

// All interfaces: HMA's Docker container fetches media from the host's bridge address.
await app.listen({ port: PORT, host: '0.0.0.0' });
app.log.info(`${APP_URL}: Coop ${app.ts.config.coop.url}, org ${app.ts.state.orgName ?? app.ts.state.orgId}${process.env.RUN_WORKER === '0' ? ', web only' : ''}`);

// Stops accepting requests, then runs the onClose hooks: tskit finishes in-flight sends to Coop
// (claims of sends cut short expire on their own), then the pool closes.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    app.close().finally(() => process.exit(0));
  });
}
