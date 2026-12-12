import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { requireSecret } from '@tskit-examples/shared/app';
import { createMediaSigner, type MediaSigner } from '@tskit/media';

const dir = () => join(DATA_DIR, 'media');

/** Post images under DATA_DIR/media, named `<post id>.<ext>`. */
export const media = {
  init: () => mkdirSync(dir(), { recursive: true }),
  write: (file: string, bytes: Uint8Array) => writeFileSync(join(dir(), file), bytes),
  read: (file: string) => readFileSync(join(dir(), file)),
  delete: (file: string) => rmSync(join(dir(), file), { force: true }),
};

let signer: MediaSigner | undefined;
/**
 * Signed media URLs for Coop, HMA and moderators. HMA runs in Docker, so MEDIA_BASE_URL must be
 * reachable from its container (the Docker bridge address on a dev box), not `localhost`.
 */
export function useMediaSigner(): MediaSigner {
  signer ??= createMediaSigner({ secret: requireSecret('MEDIA_URL_SECRET'), baseUrl: process.env.MEDIA_BASE_URL ?? APP_URL });
  return signer;
}
