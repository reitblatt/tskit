import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

import { error } from '@sveltejs/kit';
import { uiDir } from '@tskit/ui';

const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json' };

/** The @tskit/ui Web Components bundle: `elements.js` and its imports. */
export async function GET({ params }) {
  const file = resolve(uiDir, params.file);
  const type = TYPES[extname(file)];
  if (!type || !file.startsWith(uiDir.endsWith(sep) ? uiDir : uiDir + sep)) error(404, 'Not found');
  const bytes = await readFile(file).catch(() => null);
  if (!bytes) error(404, 'Not found');
  return new Response(bytes, { headers: { 'content-type': type } });
}
