// Benign synthetic test images. "Known-bad" images are just generated patterns that the
// setup script designates as bad by adding them to an HMA bank. No real imagery is used.
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFromString(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

/** Renders an RGBA buffer of random shapes; PDQ needs real structure, not flat colour. */
export function renderPattern(seed, size = 256) {
  const rnd = mulberry32(typeof seed === 'string' ? seedFromString(seed) : seed);
  const px = Buffer.alloc(size * size * 4);
  const bg = [rnd() * 255, rnd() * 255, rnd() * 255];
  for (let i = 0; i < size * size; i++) {
    const x = i % size, y = Math.floor(i / size);
    px[i * 4] = (bg[0] + x * 0.5) % 256;
    px[i * 4 + 1] = (bg[1] + y * 0.5) % 256;
    px[i * 4 + 2] = bg[2];
    px[i * 4 + 3] = 255;
  }
  for (let s = 0; s < 14; s++) {
    const cx = rnd() * size, cy = rnd() * size, r = 10 + rnd() * size * 0.3;
    const col = [rnd() * 255, rnd() * 255, rnd() * 255];
    const circle = rnd() < 0.5;
    for (let y = Math.max(0, cy - r | 0); y < Math.min(size, cy + r); y++) {
      for (let x = Math.max(0, cx - r | 0); x < Math.min(size, cx + r); x++) {
        if (circle && (x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
        const o = (y * size + x) * 4;
        px[o] = col[0]; px[o + 1] = col[1]; px[o + 2] = col[2];
      }
    }
  }
  return { width: size, height: size, data: px };
}

/**
 * The image under a seeded 8×8 grid of dark and light blocks, half of each: strong edges whatever
 * the pattern, so PDQ always gets a usable hash (HMA rejects a flat or low-contrast image's hash).
 * Banked seed images use renderPattern alone, so they keep matching what the banks hold.
 */
export function highContrast(img, seed) {
  const rnd = mulberry32(seedFromString(`contrast/${seed}`));
  const n = 8;
  const light = Array.from({ length: n * n }, (_, i) => i < (n * n) / 2);
  for (let i = light.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [light[i], light[j]] = [light[j], light[i]];
  }
  const data = Buffer.from(img.data);
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const isLight = light[Math.min(n - 1, Math.floor((y * n) / img.height)) * n + Math.min(n - 1, Math.floor((x * n) / img.width))];
      const o = (y * img.width + x) * 4;
      for (let c = 0; c < 3; c++) data[o + c] = (isLight ? 192 : 0) + (data[o + c] >> 2);
    }
  }
  return { ...img, data };
}

/** A "slightly altered copy": brightness shift, pixel noise, then lossy JPEG re-encode. */
export function alter(img, seed = 1) {
  const rnd = mulberry32(seed);
  const data = Buffer.from(img.data);
  for (let i = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = data[i + c] * 0.92 + 12 + (rnd() - 0.5) * 16;
      data[i + c] = Math.max(0, Math.min(255, v));
    }
  }
  return { ...img, data };
}

export function toPng(img) {
  const png = new PNG({ width: img.width, height: img.height });
  img.data.copy(png.data);
  return PNG.sync.write(png);
}

export function toJpeg(img, quality = 70) {
  return jpeg.encode({ width: img.width, height: img.height, data: img.data }, quality).data;
}
