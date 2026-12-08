import { inflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { alter, images, renderPattern, toPng } from '@tskit/testing';

describe('image fixtures', () => {
  it('encodes a valid RGBA PNG that round-trips', () => {
    const img = renderPattern('seed/1', 32);
    const png = toPng(img);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(32);
    expect(png.readUInt32BE(20)).toBe(32);
    const idatLength = png.readUInt32BE(33);
    const raw = inflateSync(png.subarray(41, 41 + idatLength));
    expect(raw.length).toBe((32 * 4 + 1) * 32);
    expect(raw.subarray(1, 1 + 32 * 4)).toEqual(img.data.subarray(0, 32 * 4));
  });

  it('is deterministic per seed; altered copies differ in bytes', () => {
    expect(images.pattern('a')).toEqual(images.pattern('a'));
    expect(images.pattern('a')).not.toEqual(images.pattern('b'));
    expect(images.altered('a')).not.toEqual(images.pattern('a'));
    const base = renderPattern('a', 16);
    const changed = alter(base, 3);
    const diffs = base.data.filter((v, i) => i % 4 !== 3 && Math.abs(v - changed.data[i]!) > 0).length;
    expect(diffs).toBeGreaterThan(16 * 16);
  });
});
