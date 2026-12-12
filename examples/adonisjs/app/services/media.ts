import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import env, { appUrl } from '#start/env'
import { createMediaSigner } from '@tskit/media'

/** DATA_DIR resolves against the working directory (the example's directory, also for the build). */
export const dataDir = resolve(env.get('DATA_DIR', '.data'))
const mediaDir = join(dataDir, 'media')
mkdirSync(mediaDir, { recursive: true })

/** Post images, named `<post id>.<ext>`. */
export const media = {
  write: (file: string, bytes: Buffer) => writeFileSync(join(mediaDir, file), bytes),
  read: (file: string) => readFileSync(join(mediaDir, file)),
  delete: (file: string) => rmSync(join(mediaDir, file), { force: true }),
}

// Coop, HMA and moderators fetch images through signed URLs. HMA runs in Docker, so the base URL
// must be reachable from its container (the Docker bridge), not `localhost`.
export const signer = createMediaSigner({ secret: env.get('MEDIA_URL_SECRET'), baseUrl: env.get('MEDIA_BASE_URL', appUrl) })
