// Serves the browser bundle from strings embedded in this module (dist/bundle.js), not from the
// file system, so it works wherever a bundler (Next.js, Vite, Nitro) moves the module.
import { normalizeBasePath } from './base-path.js';
import files from './bundle.js';

export interface ServeUiOptions {
  /** Where tskit is mounted; the bundle is under `{basePath}/ui/`. Default `/tskit`. */
  basePath?: string;
}

const text = (body: string, status: number, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });

/** A string is a pathname (and query), never a URL: `//host/x` is the path `//host/x`. */
const pathnameOf = (request: Request | string) =>
  typeof request === 'string' ? new URL(`http://x${request.startsWith('/') ? '' : '/'}${request}`).pathname : new URL(request.url).pathname;

/** `If-None-Match` by weak comparison (RFC 9110 §13.1.2): `*`, or a listed tag equal to `etag` ignoring `W/`. */
function noneMatch(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === '*') return true;
  return [...header.matchAll(/(?:W\/)?("[^"]*")/g)].some((m) => m[1] === etag);
}

/** Answers `GET {basePath}/ui/<file>`; `null` for any other path. See `createUiServer`. */
export type UiServer = (request: Request | string) => Response | null;

/**
 * `GET {basePath}/ui/<file>`: `elements.js` and its imports. Resolves to `null` for paths outside
 * `{basePath}/ui/`, so the app handles them. Only the bundle's own files are served: any other
 * name (`../`, encoded or not, other files) is a 404. `request` may be a pathname instead of a
 * `Request`. Paths match case-sensitively. `basePath` is normalized as `createFetchHandler`'s is,
 * once: a value no request path can match throws here.
 */
export function createUiServer(opts: ServeUiOptions = {}): UiServer {
  const prefix = `${normalizeBasePath(opts.basePath)}/ui/`;
  return (request) => {
    const pathname = pathnameOf(request);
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
  };
}

const servers = new Map<string | undefined, UiServer>();

/**
 * `createUiServer(opts)(request)`, creating the server once per `basePath`. A `basePath` no
 * request path can match throws on every call: `createUiServer` reports it once, at setup.
 */
export function serveUi(request: Request | string, opts: ServeUiOptions = {}): Response | null {
  let server = servers.get(opts.basePath);
  if (!server) servers.set(opts.basePath, (server = createUiServer(opts)));
  return server(request);
}
