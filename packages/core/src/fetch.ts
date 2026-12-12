import type { AnyTrustSafety } from './trust-safety.js';

type MaybePromise<T> = T | Promise<T>;

export type FetchUser = { id: string } | null | undefined;

export interface FetchHandlerOptions<C = void> {
  /**
   * Your auth: who is making this request. Every `{basePath}/api` route authorizes against it.
   * `context` is the handler's second argument (the framework's event or context), for apps whose
   * session lives there rather than in the request.
   */
  getUser: (request: Request, context: C) => MaybePromise<FetchUser>;
  /**
   * Mount point. Default `/tskit`. A leading slash is added and trailing ones dropped
   * (`normalizeBasePath`); a value no request path can match throws here.
   */
  basePath?: string;
}

/** Answers tskit's requests; `null` for any other path, so the app handles it. */
export type FetchHandler<C = void> = (request: Request, context: C) => Promise<Response | null>;

const WEBHOOK_BODY_LIMIT = 1024 * 1024;
const API_BODY_LIMIT = 64 * 1024;

const json = (body: unknown, status: number, headers?: Record<string, string>) => Response.json(body ?? null, { status, headers });

/** A request the handler refuses with `status`: answered with `message`, not logged. */
class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The request body's exact bytes. Past `limit` (by `content-length`, or counted while it streams,
 * so chunked bodies are bounded too) it throws 413: it stops reading and releases the stream unread
 * rather than cancelling it, which could close the connection before the 413 is sent. A stream
 * that fails mid-read (the client went away) throws 400.
 */
async function readBodyLimited(request: Request, limit: number): Promise<Uint8Array> {
  if (request.bodyUsed || request.body?.locked) {
    throw new RequestError(500, 'request body already read: pass createFetchHandler the request before anything reads its body');
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) throw new RequestError(413, 'Payload too large');
  if (!request.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      let r: Awaited<ReturnType<typeof reader.read>>;
      try {
        r = await reader.read();
      } catch {
        throw new RequestError(400, 'Request body could not be read');
      }
      if (r.done) break;
      size += r.value.byteLength;
      if (size > limit) throw new RequestError(413, 'Payload too large');
      chunks.push(r.value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** For `application/json`, its `charset`, lower-case (`utf-8` if it has none); `null` for any other type. */
function jsonCharset(contentType: string): string | null {
  const [type, ...params] = contentType.split(';');
  if (type!.trim().toLowerCase() !== 'application/json') return null;
  for (const param of params) {
    const eq = param.indexOf('=');
    if (eq < 0 || param.slice(0, eq).trim().toLowerCase() !== 'charset') continue;
    return param.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1').toLowerCase();
  }
  return 'utf-8';
}

/**
 * The encoding to decode a JSON body in. As `express.json()`: a `utf-*` charset (here one
 * `TextDecoder` knows: `utf-8`, `utf-16`, `utf-16le`, `utf-16be`); any other is a 415 with its
 * message. A byte order mark is dropped; plain `utf-16` follows it (see `decode`).
 */
function jsonEncoding(charset: string): string {
  let encoding: string | undefined;
  try {
    if (charset.startsWith('utf-')) encoding = new TextDecoder(charset).encoding;
  } catch {
    // An unknown label.
  }
  if (!encoding) throw new RequestError(415, `unsupported charset "${charset.toUpperCase()}"`);
  return encoding;
}

/** `raw` as text in `encoding`. Throws on bytes invalid in it. */
function decode(raw: Uint8Array, charset: string, encoding: string): string {
  // Plain utf-16 (little-endian to TextDecoder) is big-endian after FE FF, or when it opens with
  // a zero byte (ASCII, as JSON's first character is, in big-endian order).
  if (charset === 'utf-16' && ((raw[0] === 0xfe && raw[1] === 0xff) || (raw[0] === 0 && raw[1] !== 0))) encoding = 'utf-16be';
  return new TextDecoder(encoding, { fatal: true }).decode(raw);
}

/**
 * The API's JSON body (`undefined` for none). Every request but GET and HEAD must say
 * `Content-Type: application/json`, with or without a body; anything else is a 415 and never
 * reaches the API. A cross-site page can send that header only after a CORS preflight, which the
 * API doesn't grant, so it can't change a signed-in user's state: not with a form, a no-cors
 * `fetch` or `navigator.sendBeacon`. Like `express.json()`, only an object or array is a body, and
 * only in a `utf-*` charset.
 */
async function readJsonBody(request: Request): Promise<unknown> {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return undefined;
  const charset = jsonCharset(request.headers.get('content-type') ?? '');
  if (charset === null) throw new RequestError(415, 'Send JSON: Content-Type application/json');
  const encoding = jsonEncoding(charset);
  const raw = await readBodyLimited(request, API_BODY_LIMIT);
  if (!raw.byteLength) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(decode(raw, charset, encoding));
  } catch {
    throw new RequestError(400, 'Invalid JSON');
  }
  if (body === null || typeof body !== 'object') throw new RequestError(400, 'JSON body must be an object or array');
  return body;
}

/**
 * `basePath` as a request's `url.pathname` spells it: one leading slash, no trailing one,
 * percent-encoded; `''` for the root. Throws for a base no request path can match (`?`, `#`, dot
 * segments, `\`). Every adapter normalizes its `basePath` option with it (`createUiServer` with an
 * identical copy, since `@tskit/ui` doesn't depend on `@tskit/core`).
 */
export function normalizeBasePath(basePath = '/tskit'): string {
  const trimmed = basePath.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  const url = new URL(`http://x/${trimmed}`);
  if (url.search || url.hash || url.pathname.split('/').length !== trimmed.split('/').length + 1) {
    throw new TypeError(`basePath ${JSON.stringify(basePath)} can't match a request path`);
  }
  return url.pathname;
}

/**
 * tskit's HTTP surface as a Fetch-standard handler, for frameworks built on `Request`/`Response`
 * (Hono, Next.js route handlers, SvelteKit, React Router, Nuxt with a `Request` built from
 * `Readable.toWeb(req)`):
 *   POST {basePath}/webhook   every Coop callback (exact raw bytes, at most 1 MB)
 *   {basePath}/api/*          JSON API for the UI components (`ts.http`); JSON bodies, at most 64 kB
 * Any other path resolves to `null`. Paths match case-sensitively, with or without a trailing
 * slash. Serve the UI bundle with `createUiServer` from `@tskit/ui/serve`.
 */
export function createFetchHandler<C = void>(ts: AnyTrustSafety, opts: FetchHandlerOptions<C>): FetchHandler<C> {
  const base = normalizeBasePath(opts.basePath);
  const webhookPath = `${base}/webhook`;
  const apiPath = `${base}/api`;

  async function webhook(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== 'POST') return json({ error: 'Method not allowed' }, 405, { allow: 'POST' });
    const rawBody = await readBodyLimited(request, WEBHOOK_BODY_LIMIT);
    const result = await ts.handleWebhook({ rawBody, signature: request.headers.get('coop-signature'), deliveryId: request.headers.get('coop-delivery-id') });
    return json(result.body, result.status);
  }

  async function api(request: Request, url: URL, context: C): Promise<Response> {
    const body = await readJsonBody(request);
    const user = await opts.getUser(request, context);
    const result = await ts.http.handle({
      method: request.method,
      // The undecoded path: tskit decodes refs in it (`/status/post%3Ap1`) itself.
      path: url.pathname.slice(apiPath.length) || '/',
      query: Object.fromEntries(url.searchParams),
      body,
      user: user ? { id: String(user.id) } : null,
    });
    return json(result.body, result.status);
  }

  return async (request, context) => {
    const url = new URL(request.url);
    const isWebhook = url.pathname.replace(/\/+$/, '') === webhookPath;
    if (!isWebhook && url.pathname !== apiPath && !url.pathname.startsWith(`${apiPath}/`)) return null;
    try {
      return isWebhook ? await webhook(request) : await api(request, url, context);
    } catch (e) {
      if (e instanceof RequestError) return json({ error: e.message }, e.status);
      console.error('[tskit]', e);
      return json({ error: 'Something went wrong' }, 500);
    }
  };
}
