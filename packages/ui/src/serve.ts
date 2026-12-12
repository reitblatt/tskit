// Serves the browser bundle from strings embedded in this module (dist/bundle.js), not from the
// file system, so it works wherever a bundler (Next.js, Vite, Nitro) moves the module.
import files from './bundle.js';

export interface ServeUiOptions {
  /** Where tskit is mounted; the bundle is under `{basePath}/ui/`. Default `/tskit`. */
  basePath?: string;
}

const text = (body: string, status: number, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });

/**
 * `GET {basePath}/ui/<file>`: `elements.js` and its imports. Resolves to `null` for paths outside
 * `{basePath}/ui/`, so the app handles them. Only the bundle's own file names are served: any other
 * name (`../`, encoded or not, subdirectories) is a 404.
 */
export function serveUi(request: Request | string, opts: ServeUiOptions = {}): Response | null {
  const pathname = typeof request === 'string' ? new URL(request, 'http://x').pathname : new URL(request.url).pathname;
  const prefix = `${(opts.basePath ?? '/tskit').replace(/\/+$/, '')}/ui/`;
  if (!pathname.startsWith(prefix)) return null;
  const method = typeof request === 'string' ? 'GET' : request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return text('Method not allowed', 405, { allow: 'GET, HEAD' });
  if (!files) throw new Error('@tskit/ui was built without its bundle: run scripts/embed-bundle.js after tsc (pnpm build does)');
  const name = pathname.slice(prefix.length);
  const file = Object.hasOwn(files, name) ? files[name] : undefined;
  if (!file) return text('Not found', 404);
  const headers = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', etag: file.etag, 'x-content-type-options': 'nosniff' };
  if (typeof request !== 'string' && request.headers.get('if-none-match')?.split(',').some((t) => t.trim() === file.etag)) return new Response(null, { status: 304, headers });
  return new Response(method === 'HEAD' ? null : file.body, { status: 200, headers });
}
