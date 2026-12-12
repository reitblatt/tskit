import { mkdirSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Injectable } from '@nestjs/common';
import { createMediaSigner } from '@tskit/media';

import { env } from '../env.js';

/** Post images under DATA_DIR/media, and the signed URLs Coop, HMA and moderators fetch them from. */
@Injectable()
export class MediaStore {
  private readonly dir = join(env.dataDir, 'media');
  // Signed URLs bypass visibility rules until they expire: held and blocked images must not be public.
  readonly signer = createMediaSigner({ secret: env.mediaUrlSecret, baseUrl: env.mediaBaseUrl });

  constructor() {
    mkdirSync(this.dir, { recursive: true });
  }

  write = (file: string, bytes: Uint8Array) => writeFile(join(this.dir, file), bytes);
  read = (file: string) => readFile(join(this.dir, file));
  delete = (file: string) => rm(join(this.dir, file), { force: true });
}
