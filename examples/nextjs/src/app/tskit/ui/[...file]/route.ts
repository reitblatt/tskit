import { readFile } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';

import { uiDir } from '@/lib/ui';

const TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.map': 'application/json', '.css': 'text/css; charset=utf-8' };

/** The @tskit/ui Web Components bundle: `elements.js` and its imports. */
export async function GET(_req: Request, { params }: { params: Promise<{ file: string[] }> }) {
  const path = join(uiDir, ...(await params).file);
  const type = TYPES[extname(path)];
  if (!type || !path.startsWith(uiDir.endsWith(sep) ? uiDir : uiDir + sep)) return new Response('Not found', { status: 404 });
  try {
    return new Response(await readFile(path), { headers: { 'content-type': type, 'cache-control': 'no-cache' } });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}
