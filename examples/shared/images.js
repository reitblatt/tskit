// Test images: generated patterns, no real imagery. A "known-bad" image is a pattern the config
// seeds into a bank. JPEG fixtures are near-duplicates re-encoded lossily, as a re-upload would be.
import { randomBytes } from 'node:crypto';

import { alter, highContrast, renderPattern, toPng } from '@tskit/testing';

import { SEEDS } from './tskit-config.js';

/** PNG bytes of a bank seed (tskit.config.js). */
export const seedImage = (id) => toPng(renderPattern(id));

const toJpeg = async (img, quality = 70) => {
  const { default: jpeg } = await import('jpeg-js');
  return jpeg.encode({ width: img.width, height: img.height, data: img.data }, quality).data;
};

// High-contrast, so HMA always gets a PDQ hash and the gate's verdict is about banks, not hashing.
const uniqueImage = (tag) => highContrast(renderPattern(`unique/${tag}`), `unique/${tag}`);

/** Playwright `setInputFiles` payloads. */
export const images = {
  unique: (tag = randomBytes(4).toString('hex')) => ({ name: `${tag}.png`, mimeType: 'image/png', buffer: toPng(uniqueImage(tag)) }),
  /** Brightness shift, pixel noise and a JPEG re-encode of `unique(tag)`: still a PDQ match. */
  uniqueAltered: async (tag) => ({ name: `${tag}-alt.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(await toJpeg(alter(uniqueImage(tag), 7))) }),
  knownBad: () => ({ name: 'kb.png', mimeType: 'image/png', buffer: seedImage(SEEDS.knownBad) }),
  knownBadAltered: async () => ({ name: 'kb-alt.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(await toJpeg(alter(renderPattern(SEEDS.knownBad), 3))) }),
  needsReview: () => ({ name: 'nr.png', mimeType: 'image/png', buffer: seedImage(SEEDS.needsReview) }),
};
