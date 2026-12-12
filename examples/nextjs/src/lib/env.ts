import { requireSecret } from '@tskit-examples/shared/app';
import { framework } from '@tskit-examples/shared/frameworks';

let cached: { appUrl: string; worker: boolean; sessionSecret: string; mediaUrlSecret: string } | undefined;

/** Read at runtime (not at build time); throws without the secrets. */
export function env() {
  if (cached) return cached;
  const port = process.env.PORT ?? framework('nextjs').port;
  cached = {
    appUrl: (process.env.APP_URL ?? `http://localhost:${port}`).replace(/\/$/, ''),
    // RUN_WORKER=0: a web-only process; another process runs tskit's poller.
    worker: process.env.RUN_WORKER !== '0',
    sessionSecret: requireSecret('SESSION_SECRET'),
    mediaUrlSecret: requireSecret('MEDIA_URL_SECRET'),
  };
  return cached;
}
