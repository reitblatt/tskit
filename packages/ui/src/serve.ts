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
 * `basePath` as a request's `url.pathname` spells it: one leading slash, no trailing one,
 * percent-encoded. Throws for a base no request path can match (`?`, `#`, dot segments, `\`).
 */
function mountPath(basePath = '/tskit'): string {
  const trimmed = basePath.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  const url = new URL(`http://x/${trimmed}`);
  if (url.search || url.hash || url.pathname.split('/').length !== trimmed.split('/').length + 1) {
    throw new TypeError(`basePath ${JSON.stringify(basePath)} can't match a request path`);
  }
  return url.pathname;
}

/** A string is a pathname (and query), never a URL: `//host/x` is the path `//host/x`. */
const pathnameOf = (request: Request | string) =>
  typeof request === 'string' ? new URL(`http://x${request.startsWith('/') ? '' : '/'}${request}`).pathname : new URL(request.url).pathname;

/** `If-None-Match` by weak comparison (RFC 9110 §13.1.2): `*`, or a listed tag equal to `etag` ignoring `W/`. */
function noneMatch(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === '*') return true;
  return [...header.matchAll(/(?:W\/)?("[^"]*")/g)].some((m) => m[1] === etag);
}

/**
 * `GET {basePath}/ui/<file>`: `elements.js` and its imports. Resolves to `null` for paths outside
 * `{basePath}/ui/`, so the app handles them. Only the bundle's own files are served: any other
 * name (`../`, encoded or not, other files) is a 404. `request` may be a pathname instead of a
 * `Request`. Paths match case-sensitively.
 */
export function serveUi(request: Request | string, opts: ServeUiOptions = {}): Response | null {
  const pathname = pathnameOf(request);
  const prefix = `${mountPath(opts.basePath)}/ui/`;
  if (!pathname.startsWith(prefix)) return null;
  const method = typeof request === 'string' ? 'GET' : request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return text('Method not allowed', 405, { allow: 'GET, HEAD' });
  if (!files) throw new Error('@tskit/ui was built without its bundle: run scripts/embed-bundle.js after tsc (pnpm build does)');
  const name = pathname.slice(prefix.length);
  const file = Object.hasOwn(files, name) ? files[name] : undefined;
  if (!file) return text('Not found', 404);
  const headers = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', etag: file.etag, 'x-content-type-options': 'nosniff' };
  if (typeof request !== 'string' && noneMatch(request.headers.get('if-none-match'), file.etag)) return new Response(null, { status: 304, headers });
  return new Response(method === 'HEAD' ? null : file.body, { status: 200, headers });
}
