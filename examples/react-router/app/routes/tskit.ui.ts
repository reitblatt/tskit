// GET /tskit/ui/*: the @tskit/ui Web Components bundle, `elements.js` and its imports.
import { readFile } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';

import { uiDir } from '@tskit/ui';

import type { Route } from './+types/tskit.ui';

const TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.map': 'application/json', '.css': 'text/css; charset=utf-8' };
const ROOT = uiDir.endsWith(sep) ? uiDir : uiDir + sep;

export async function loader({ params }: Route.LoaderArgs) {
  const path = join(ROOT, params['*']);
  const type = TYPES[extname(path)];
  if (!type || !path.startsWith(ROOT)) return new Response('Not found', { status: 404 });
  try {
    return new Response(await readFile(path), { headers: { 'content-type': type, 'cache-control': 'no-cache' } });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}
