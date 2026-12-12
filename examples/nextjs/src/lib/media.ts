import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { createMediaSigner } from '@tskit/media';

import { env } from './env';

const dir = join(resolve(/* turbopackIgnore: true */ process.env.DATA_DIR ?? '.data'), 'media');

/** Post images under DATA_DIR/media, named `<post id>.<ext>`. */
export const media = {
  write(file: string, bytes: Uint8Array) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), bytes);
  },
  read: (file: string) => readFileSync(join(dir, file)),
  delete: (file: string) => rmSync(join(dir, file), { force: true }),
};

// Coop, HMA and moderators fetch images unauthenticated through signed URLs. HMA runs in Docker:
// MEDIA_BASE_URL must be reachable from its container, not `localhost`.
let s: ReturnType<typeof createMediaSigner> | undefined;
export const signer = () => (s ??= createMediaSigner({ secret: env().mediaUrlSecret, baseUrl: process.env.MEDIA_BASE_URL ?? env().appUrl }));
