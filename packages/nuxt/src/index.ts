import { Readable } from 'node:stream';

import { type AnyTrustSafety, createFetchHandler, type FetchHandler, normalizeBasePath } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';
import { createError, defineEventHandler, type EventHandler, type EventHandlerRequest, getRequestURL, type H3Event, setResponseHeader } from 'h3';

type MaybePromise<T> = T | Promise<T>;

/** Your auth: who is making this request. */
export type GetUser = (event: H3Event) => MaybePromise<{ id: string } | null | undefined>;

/**
 * tskit, or a function that resolves to it (such as a Nitro util that awaits its startup). The
 * function is called on each request this package's handlers answer, so it should return the same
 * instance every time.
 */
export type TrustSafetySource = AnyTrustSafety | (() => MaybePromise<AnyTrustSafety>);

const resolve = (ts: TrustSafetySource) => (typeof ts === 'function' ? ts() : ts);

export interface TskitHandlerOptions {
  /** Your auth: who is making this request. Every `{basePath}/api` route authorizes against it. */
  getUser: GetUser;
  /**
   * Mount point. Default `/tskit`. Normalized as `createFetchHandler` does: a leading slash is
   * added and trailing ones dropped; a value no request path can match throws here.
   */
  basePath?: string;
}

/**
 * The request as a Fetch `Request` whose body streams with backpressure from the Node request:
 * h3's `toWebRequest` queues the whole body as it arrives, past tskit's limits.
 */
function webRequest(event: H3Event, url: URL): Request {
  const method = event.method.toUpperCase();
  const body = method === 'GET' || method === 'HEAD' ? undefined : (Readable.toWeb(event.node.req) as ReadableStream<Uint8Array>);
  return new Request(url, { method, headers: event.headers, body, duplex: 'half' } as RequestInit);
}

/**
 * tskit's routes as an h3 event handler, on `createFetchHandler` and `createUiServer`:
 *   POST {basePath}/webhook        every Coop callback (exact raw bytes, at most 1 MB)
 *   {basePath}/api/*               JSON API for the UI components (`ts.http`)
 *   GET  {basePath}/ui/<file>      the Web Components bundle
 * For any other path it returns `undefined` without reading the body, so h3 moves on: use it as a
 * Nitro route (`server/routes/tskit/[...path].ts`) or as server middleware. Put it before anything
 * that reads the request body.
 */
export function tskitHandler(ts: TrustSafetySource, opts: TskitHandlerOptions): EventHandler<EventHandlerRequest, Promise<Response | undefined>> {
  const base = normalizeBasePath(opts.basePath);
  const ui = createUiServer({ basePath: opts.basePath });
  let fetchHandler: FetchHandler<H3Event> | undefined;
  // The paths createFetchHandler and createUiServer answer: only these get a Request built and
  // their body streamed, so other routes can still read theirs.
  const isTskitPath = (pathname: string) =>
    pathname.replace(/\/+$/, '') === `${base}/webhook` || pathname === `${base}/api` || pathname.startsWith(`${base}/api/`) || pathname.startsWith(`${base}/ui/`);

  return defineEventHandler(async (event) => {
    const url = getRequestURL(event);
    if (!isTskitPath(url.pathname)) return undefined;
    fetchHandler ??= createFetchHandler(await resolve(ts), { getUser: (_request, e: H3Event) => opts.getUser(e), basePath: opts.basePath });
    const request = webRequest(event, url);
    const response = (await fetchHandler(request, event)) ?? ui(request);
    if (!response) return undefined;
    // Past a body limit the rest is never read: close the connection once the 413 is sent.
    if (response.status === 413) setResponseHeader(event, 'connection', 'close');
    return response;
  });
}

export interface RequireActiveOptions {
  getUser: GetUser;
  /** Paths suspended users can still use (e.g. account and appeal pages). Strings match as prefixes. */
  except?: (string | RegExp)[];
  /** Answers a suspended user instead of the default 403: h3 sends what it returns, or the error it throws. */
  onBlocked?: (event: H3Event) => unknown;
}

/**
 * Blocks suspended users: a 403 `Your account is suspended.` (an h3 error) unless `onBlocked`
 * answers instead. Signed-out requests pass. Use it as server middleware with `except` for
 * account and appeal routes, in a route's `onRequest`, or call it from a handler
 * (`await activeOnly(event)`).
 */
export function requireActive(ts: TrustSafetySource, opts: RequireActiveOptions): EventHandler<EventHandlerRequest, Promise<unknown>> {
  const except = opts.except ?? [];
  return defineEventHandler(async (event) => {
    const path = getRequestURL(event).pathname;
    if (except.some((p) => (typeof p === 'string' ? path.startsWith(p) : p.test(path)))) return undefined;
    const user = await opts.getUser(event);
    if (!user) return undefined;
    const t = await resolve(ts);
    if (await t.isActive(t.ref(t.userEntity, user.id))) return undefined;
    if (opts.onBlocked) return opts.onBlocked(event);
    throw createError({ statusCode: 403, statusMessage: 'Your account is suspended.' });
  });
}
