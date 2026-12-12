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
  /** Mount point. Default `/tskit`. */
  basePath?: string;
}

/** Answers tskit's requests; `null` for any other path, so the app handles it. */
export type FetchHandler<C = void> = (request: Request, context: C) => Promise<Response | null>;

const WEBHOOK_BODY_LIMIT = 1024 * 1024;
const API_BODY_LIMIT = 64 * 1024;

const json = (body: unknown, status: number, headers?: Record<string, string>) => Response.json(body ?? null, { status, headers });
const tooLarge = () => json({ error: 'Payload too large' }, 413);

/**
 * The request body's exact bytes, or `null` once it exceeds `limit` (by `content-length`, or
 * counted while it streams, so chunked bodies are bounded too). Past the limit it stops reading
 * and releases the stream unread rather than cancelling it, which could close the connection
 * before the 413 is sent.
 */
async function readBodyLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) return null;
  if (!request.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      size += r.value.byteLength;
      if (size > limit) return null;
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

const isJson = (contentType: string | null) => contentType?.split(';')[0]!.trim().toLowerCase() === 'application/json';

/**
 * tskit's HTTP surface as a Fetch-standard handler, for frameworks built on `Request`/`Response`
 * (Hono, Next.js route handlers, SvelteKit, React Router, Nuxt via `toWebRequest`):
 *   POST {basePath}/webhook   every Coop callback (exact raw bytes, at most 1 MB)
 *   {basePath}/api/*          JSON API for the UI components (`ts.http`); JSON bodies, at most 64 kB
 * Any other path resolves to `null`. Serve the UI bundle with `serveUi` from `@tskit/ui/serve`.
 */
export function createFetchHandler<C = void>(ts: AnyTrustSafety, opts: FetchHandlerOptions<C>): FetchHandler<C> {
  const base = (opts.basePath ?? '/tskit').replace(/\/+$/, '');
  const webhookPath = `${base}/webhook`;
  const apiPath = `${base}/api`;

  async function webhook(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== 'POST') return json({ error: 'Method not allowed' }, 405, { allow: 'POST' });
    const rawBody = await readBodyLimited(request, WEBHOOK_BODY_LIMIT);
    if (!rawBody) return tooLarge();
    const result = await ts.handleWebhook({ rawBody, signature: request.headers.get('coop-signature'), deliveryId: request.headers.get('coop-delivery-id') });
    return json(result.body, result.status);
  }

  async function api(request: Request, url: URL, context: C): Promise<Response> {
    let body: unknown;
    if (isJson(request.headers.get('content-type'))) {
      const raw = await readBodyLimited(request, API_BODY_LIMIT);
      if (!raw) return tooLarge();
      if (raw.byteLength) {
        try {
          body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
        } catch {
          return json({ error: 'Invalid JSON' }, 400);
        }
      }
    }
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
    const isWebhook = url.pathname === webhookPath;
    if (!isWebhook && url.pathname !== apiPath && !url.pathname.startsWith(`${apiPath}/`)) return null;
    try {
      return isWebhook ? await webhook(request) : await api(request, url, context);
    } catch (e) {
      console.error('[tskit]', e);
      return json({ error: 'Something went wrong' }, 500);
    }
  };
}
