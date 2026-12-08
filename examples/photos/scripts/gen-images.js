// Writes a few sample images to data/samples for manual testing in the browser.
import fs from 'node:fs';
import path from 'node:path';
import { renderPattern, alter, toPng, toJpeg } from './images.js';

const out = path.resolve(import.meta.dirname, '../data/samples');
fs.mkdirSync(out, { recursive: true });
const seeds = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'seed-images.json'), 'utf8'));
for (const [name, seed] of Object.entries(seeds)) {
  const img = renderPattern(seed);
  fs.writeFileSync(path.join(out, `${name}.png`), toPng(img));
  fs.writeFileSync(path.join(out, `${name}-altered.jpg`), toJpeg(alter(img)));
}
fs.writeFileSync(path.join(out, 'benign.png'), toPng(renderPattern(`benign-${Date.now()}`)));
console.log(`wrote samples to ${out}`);
