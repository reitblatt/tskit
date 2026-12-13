// Everything a request needs, created once at startup (server/app.ts) and handed to loaders and
// actions through the router context (`context.get(servicesContext)`).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { requireSecret } from '@tskit-examples/shared/app';
import { databaseUrl, framework } from '@tskit-examples/shared/frameworks';
import { createFetchHandler } from '@tskit/core';
import { createMediaSigner } from '@tskit/media';
import { createUiServer } from '@tskit/ui/serve';
import { createCookieSessionStorage, type RouterContextProvider } from 'react-router';

import { openDb } from '../../database/db';
import { userContext } from '../context';
import { makeTrustSafety, type Media } from './trust-safety';

/**
 * Where tskit is served. app/routes.ts, root.tsx's `tskit-base` meta and script, and the webhook URL
 * from the shared examples/shared/tskit-config.js (registered with Coop by `tskit sync`) spell it too.
 */
const TSKIT_BASE = '/tskit';

/** `root`: the example's directory (tskit.config.js, .tskit/state.json, drizzle/). */
export async function startServices(root: string) {
  const PORT = Number(process.env.PORT ?? framework('react-router').port);
  const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
  const DATA_DIR = resolve(root, process.env.DATA_DIR ?? '.data');
  // RUN_WORKER=0: a web-only process; another process runs tskit's poller.
  const WORKER = process.env.RUN_WORKER !== '0';
  const SESSION_SECRET = requireSecret('SESSION_SECRET');
  const MEDIA_URL_SECRET = requireSecret('MEDIA_URL_SECRET');

  const { db, pool } = await openDb(process.env.DATABASE_URL ?? databaseUrl('react-router'), join(root, 'drizzle'));

  const mediaDir = join(DATA_DIR, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const media: Media = {
    write: (file, bytes) => writeFileSync(join(mediaDir, file), bytes),
    read: (file) => readFileSync(join(mediaDir, file)),
    delete: (file) => rmSync(join(mediaDir, file), { force: true }),
  };
  // HMA runs in Docker and fetches these too, so the base URL must be reachable from its container
  // (and from moderators' browsers), not `localhost`.
  const signer = createMediaSigner({ secret: MEDIA_URL_SECRET, baseUrl: process.env.MEDIA_BASE_URL ?? APP_URL });

  let ts;
  try {
    ts = makeTrustSafety({ db, root, appUrl: APP_URL, signer, media, worker: WORKER });
  } catch (e) {
    throw new Error(`${(e as Error).message}\nRun \`pnpm provision\` first (see README).`, { cause: e });
  }
  // The tskit tables: an app could put `tskit migrations sql` into a drizzle-kit custom migration instead.
  await ts.storage.migrate();
  await ts.ready();

  // A signed user id in a cookie; `Secure` when the app is served over https.
  const sessions = createCookieSessionStorage<{ userId: string }>({
    cookie: { name: 'sid', httpOnly: true, sameSite: 'lax', secure: APP_URL.startsWith('https:'), path: '/', secrets: [SESSION_SECRET] },
  });

  return {
    db,
    ts,
    /** tskit's webhook and JSON API (routes/tskit.ts), as the root middleware's session user. */
    tskit: createFetchHandler(ts, {
      basePath: TSKIT_BASE,
      getUser: (_request, context: Readonly<RouterContextProvider>) => context.get(userContext),
    }),
    /** tskit's UI bundle (routes/tskit.ts). */
    tskitUi: createUiServer({ basePath: TSKIT_BASE }),
    media,
    signer,
    sessions,
    appUrl: APP_URL,
    worker: WORKER,
    debugRoutes: process.env.ENABLE_DEBUG_ROUTES === '1',
    /** Finishes in-flight sends to Coop; claims of sends cut short expire on their own. */
    async close() {
      await ts.close();
      await pool.end();
    },
  };
}

export type Services = Awaited<ReturnType<typeof startServices>>;
