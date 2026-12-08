// Benign synthetic test images. A "known-bad" image is just a generated pattern that a test
// setup puts in a hash bank; no real imagery is involved. PDQ needs real structure, not flat colour.
import { crc32, deflateSync } from 'node:zlib';

export interface RgbaImage {
  width: number;
  height: number;
  data: Buffer;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedFromString(s: string): number {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

/** Deterministic pattern of shapes over a gradient for a seed string. */
export function renderPattern(seed: string | number, size = 256): RgbaImage {
  const rnd = mulberry32(typeof seed === 'string' ? seedFromString(seed) : seed);
  const px = Buffer.alloc(size * size * 4);
  const bg = [rnd() * 255, rnd() * 255, rnd() * 255];
  for (let i = 0; i < size * size; i++) {
    const x = i % size;
    const y = Math.floor(i / size);
    px[i * 4] = (bg[0]! + x * 0.5) % 256;
    px[i * 4 + 1] = (bg[1]! + y * 0.5) % 256;
    px[i * 4 + 2] = bg[2]!;
    px[i * 4 + 3] = 255;
  }
  for (let s = 0; s < 14; s++) {
    const cx = rnd() * size;
    const cy = rnd() * size;
    const r = 10 + rnd() * size * 0.3;
    const col = [rnd() * 255, rnd() * 255, rnd() * 255];
    const circle = rnd() < 0.5;
    for (let y = Math.max(0, (cy - r) | 0); y < Math.min(size, cy + r); y++) {
      for (let x = Math.max(0, (cx - r) | 0); x < Math.min(size, cx + r); x++) {
        if (circle && (x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
        const o = (y * size + x) * 4;
        px[o] = col[0]!;
        px[o + 1] = col[1]!;
        px[o + 2] = col[2]!;
      }
    }
  }
  return { width: size, height: size, data: px };
}

/**
 * The image under a seeded 8×8 grid of dark and light blocks, half of each: strong edges whatever
 * the pattern, so PDQ always gets a usable hash (a flat or low-contrast image gets none, and HMA
 * rejects it). Each seed gives a different grid, so different seeds don't match each other.
 */
export function highContrast(img: RgbaImage, seed: string | number): RgbaImage {
  const rnd = mulberry32(typeof seed === 'string' ? seedFromString(`contrast/${seed}`) : seed ^ 0x5bd1e995);
  const n = 8;
  const light = Array.from({ length: n * n }, (_, i) => i < (n * n) / 2);
  for (let i = light.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [light[i], light[j]] = [light[j]!, light[i]!];
  }
  const data = Buffer.from(img.data);
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const isLight = light[Math.min(n - 1, Math.floor((y * n) / img.height)) * n + Math.min(n - 1, Math.floor((x * n) / img.width))];
      const o = (y * img.width + x) * 4;
      // Dark blocks span 0–63, light ones 192–255: at least 128 apart, pattern detail kept inside.
      for (let c = 0; c < 3; c++) data[o + c] = (isLight ? 192 : 0) + (data[o + c]! >> 2);
    }
  }
  return { ...img, data };
}

/** A near-duplicate: brightness shift plus pixel noise. Still a perceptual-hash match. */
export function alter(img: RgbaImage, seed = 1): RgbaImage {
  const rnd = mulberry32(seed);
  const data = Buffer.from(img.data);
  for (let i = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = data[i + c]! * 0.92 + 12 + (rnd() - 0.5) * 16;
      data[i + c] = Math.max(0, Math.min(255, v));
    }
  }
  return { ...img, data };
}

function chunk(type: string, body: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([len, typed, crc]);
}

/** Minimal RGBA PNG encoder (no filter), so fixtures need no image library. */
export function toPng(img: RgbaImage): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(img.width, 0);
  header.writeUInt32BE(img.height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const stride = img.width * 4;
  const raw = Buffer.alloc((stride + 1) * img.height);
  for (let y = 0; y < img.height; y++) img.data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const images = {
  /** PNG for a seed; the same seed always gives the same image. */
  pattern: (seed: string) => toPng(renderPattern(seed)),
  /** Near-duplicate PNG of `pattern(seed)`. */
  altered: (seed: string, noiseSeed = 7) => toPng(alter(renderPattern(seed), noiseSeed)),
  /** An image no bank should match; high-contrast, so it always gets a PDQ hash. */
  unrelated: () => {
    const seed = `unrelated/${Date.now()}/${Math.random()}`;
    return toPng(highContrast(renderPattern(seed), seed));
  },
};
