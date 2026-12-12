// The app's services, started once by the `init` hook (hooks.server.js) before the server takes
// requests: the database and its tables, media files, and tskit (its tables, `ts.ready()`, and its
// poller unless RUN_WORKER=0). Routes import `ts`, `media` and `signer` from here.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { requireSecret } from '@tskit-examples/shared/app';
import { createMediaSigner } from '@tskit/media';

import { db, pool, prepareDatabase } from './db/index.js';
import { APP_URL, DATA_DIR, MEDIA_BASE_URL, WORKER } from './env.js';
import { makeTrustSafety } from './trust-safety.js';

const mediaDir = join(DATA_DIR, 'media');
export const media = {
  write: (file, bytes) => writeFileSync(join(mediaDir, file), bytes),
  read: (file) => readFileSync(join(mediaDir, file)),
  delete: (file) => rmSync(join(mediaDir, file), { force: true }),
};

export const secrets = { session: '', media: '' };
/** @type {ReturnType<typeof makeTrustSafety>} */
export let ts;
/** @type {ReturnType<typeof createMediaSigner>} */
export let signer;

export const userRef = (id) => ts.ref('user', id);
export const postRef = (id) => ts.ref('post', id);
export const commentRef = (id) => ts.ref('comment', id);

export async function start() {
  try {
    secrets.session = requireSecret('SESSION_SECRET');
    secrets.media = requireSecret('MEDIA_URL_SECRET');
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  await prepareDatabase();
  mkdirSync(mediaDir, { recursive: true });
  // HMA runs in Docker and fetches media too, so the base URL must be reachable from its container
  // (and from moderators' browsers), not `localhost`.
  signer = createMediaSigner({ secret: secrets.media, baseUrl: MEDIA_BASE_URL });
  try {
    ts = makeTrustSafety({ db, appUrl: APP_URL, signer, media, worker: WORKER });
  } catch (e) {
    console.error(`${e.message}\nRun \`pnpm provision\` first (see README).`);
    process.exit(1);
  }
  // The tskit tables: an app with its own migration tool applies `tskit migrations sql` instead.
  await ts.storage.migrate();
  await ts.ready();
  console.log(`tskit ready (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId}${WORKER ? '' : ', web only'})`);
}

/** Finishes in-flight sends to Coop; claims of sends cut short expire on their own. */
export async function stop() {
  await ts?.close();
  await pool.end();
}
