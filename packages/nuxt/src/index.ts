import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

import { type AnyTrustSafety, createFetchHandler, type FetchHandler, normalizeBasePath } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';
import { createError, defineEventHandler, type EventHandler, type EventHandlerRequest, type H3Event, setResponseHeader } from 'h3';

type MaybePromise<T> = T | Promise<T>;
type Body = RequestInit['body'];

/** Your auth: who is making this request. */
export type GetUser = (event: H3Event) => MaybePromise<{ id: string } | null | undefined>;

/**
 * tskit, or a function that resolves to it (such as a Nitro util that awaits its startup). The
 * function is called on each request this package's handlers answer, so it should return the same
 * instance every time.
 */
export type TrustSafetySource = AnyTrustSafety | (() => MaybePromise<AnyTrustSafety>);

const resolve = async (ts: TrustSafetySource) => (typeof ts === 'function' ? ts() : ts);

/**
 * The request target as the client sent it: path and query, undecoded (h3's `event.path` is
 * decoded, and tskit decodes refs in API paths itself). `undefined` for one that isn't a path.
 */
function rawTarget(event: H3Event): string | undefined {
  const req = event.node?.req as (IncomingMessage & { originalUrl?: string }) | undefined;
  const target = req?.originalUrl ?? req?.url ?? event.path;
  return target?.startsWith('/') ? target : undefined;
}

/** Only path and query are read from the URL; the host is fixed so a malformed `Host` can't break it. */
const ORIGIN = 'http://tskit.invalid';

const json = (body: unknown, status: number, headers?: Record<string, string>) => Response.json(body, { status, headers });

/** Methods a Fetch `Request` can't carry. */
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

const ALREADY_READ = Symbol('already read');

/** h3's cache of a body `readRawBody` (and so `readBody`) has read. */
const RAW_BODY = Symbol.for('h3RawBody');

const isBytes = (v: unknown): v is string | Uint8Array => typeof v === 'string' || v instanceof Uint8Array;

/**
 * The body to hand `createFetchHandler`, without buffering it: the Fetch request's body where the
 * runtime has one (Nitro's non-Node presets, h3's `toWebHandler`), else the Node request as a
 * stream with backpressure (`Readable.toWeb`; h3's `toWebRequest` queues the whole body as it
 * arrives). Exact bytes something already read are reused; a body read and parsed into something
 * else is `ALREADY_READ`.
 */
async function bodyOf(event: H3Event): Promise<{ body: Body; streamed: boolean } | typeof ALREADY_READ> {
  const web = event.web?.request;
  if (web) return web.bodyUsed || web.body?.locked ? ALREADY_READ : { body: web.body, streamed: false };
  const given = (event as { _requestBody?: Body | null })._requestBody;
  if (given !== undefined) return given instanceof ReadableStream && given.locked ? ALREADY_READ : { body: given, streamed: false };
  const req = event.node.req as IncomingMessage & { [RAW_BODY]?: Promise<unknown>; rawBody?: unknown; body?: unknown };
  if (req[RAW_BODY]) {
    const raw = await req[RAW_BODY];
    return isBytes(raw) || raw === undefined ? { body: raw as Body | undefined, streamed: false } : ALREADY_READ;
  }
  for (const cached of [req.rawBody, req.body]) if (isBytes(cached)) return { body: cached as Body, streamed: false };
  if ('body' in req || 'rawBody' in req || req.readableDidRead || req.readableEnded) return ALREADY_READ;
  return { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, streamed: true };
}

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
 * tskit's routes as an h3 event handler, on `createFetchHandler` and `createUiServer`:
 *   POST {basePath}/webhook        every Coop callback (exact raw bytes, at most 1 MB)
 *   {basePath}/api/*               JSON API for the UI components (`ts.http`)
 *   GET  {basePath}/ui/<file>      the Web Components bundle (answered without resolving `ts`)
 * For any other path it returns `undefined` without reading the body, so h3 moves on: use it as a
 * Nitro route (`server/routes/tskit/[...path].ts`) or as server middleware. Paths match as sent:
 * case-sensitively, and only when URL normalization (dot segments, `\`) leaves them unchanged.
 * Put it before anything that reads the request body; one that has read it is a 500 here, unless
 * its exact bytes were kept (h3's `readRawBody`, a `rawBody` buffer).
 */
export function tskitHandler(ts: TrustSafetySource, opts: TskitHandlerOptions): EventHandler<EventHandlerRequest, Promise<Response | undefined>> {
  const base = normalizeBasePath(opts.basePath);
  const ui = createUiServer({ basePath: opts.basePath });
  let fetchHandler: FetchHandler<H3Event> | undefined;
  // The paths createFetchHandler and createUiServer answer: only these get a Request built and
  // their body streamed, so other routes can still read theirs.
  const kindOf = (pathname: string) => {
    if (pathname.replace(/\/+$/, '') === `${base}/webhook`) return 'webhook';
    if (pathname === `${base}/api` || pathname.startsWith(`${base}/api/`)) return 'api';
    if (pathname.startsWith(`${base}/ui/`)) return 'ui';
    return null;
  };
  const allow = { webhook: 'POST', api: 'GET, HEAD, POST', ui: 'GET, HEAD' } as const;

  return defineEventHandler(async (event) => {
    const target = rawTarget(event);
    if (!target) return undefined;
    const url = new URL(`${ORIGIN}${target}`);
    // A path URL parsing changes (`/x/../tskit/api`) isn't the one h3 and Nitro route on.
    if (url.pathname !== target.split('?')[0]) return undefined;
    const kind = kindOf(url.pathname);
    if (!kind) return undefined;
    const method = event.method.toUpperCase();
    if (FORBIDDEN_METHODS.has(method)) return json({ error: 'Method not allowed' }, 405, { allow: allow[kind] });
    if (kind === 'ui') return ui(new Request(url, { method, headers: event.headers })) ?? undefined;

    let response: Response | null;
    let streamed = false;
    try {
      fetchHandler ??= createFetchHandler(await resolve(ts), { getUser: (_request, e: H3Event) => opts.getUser(e), basePath: opts.basePath });
      const source = method === 'GET' || method === 'HEAD' ? { body: undefined, streamed: false } : await bodyOf(event);
      if (source === ALREADY_READ) {
        return json({ error: 'request body already read: put tskitHandler before anything that reads the request body' }, 500);
      }
      streamed = source.streamed;
      const request = new Request(url, { method, headers: event.headers, body: source.body, duplex: 'half' } as RequestInit);
      response = await fetchHandler(request, event);
    } catch (e) {
      console.error('[tskit]', e);
      response = json({ error: 'Something went wrong' }, 500);
    }
    // A body left partly unread (a 413, or a 405 or 415 answered before reading it) would stall
    // the next request on this connection: close it once the response is sent.
    if (streamed && !event.node.req.complete) setResponseHeader(event, 'connection', 'close');
    return response ?? undefined;
  });
}

export interface RequireActiveOptions {
  getUser: GetUser;
  /** Paths suspended users can still use (e.g. account and appeal pages). Strings match `event.path` as prefixes. */
  except?: (string | RegExp)[];
  /**
   * The error to throw for a suspended user instead of h3's 403 `Your account is suspended.`,
   * e.g. `createError({ statusCode: 403, data: { … } })`.
   */
  onBlocked?: (event: H3Event) => MaybePromise<Error>;
}

/**
 * Blocks suspended users by throwing an h3 error (a 403 `Your account is suspended.`, or
 * `onBlocked(event)`'s), so the request stops however it is used: as server middleware (with
 * `except` for account and appeal routes), in a route's `onRequest`, or called from a handler
 * (`await activeOnly(event)`). Signed-out requests pass.
 */
export function requireActive(ts: TrustSafetySource, opts: RequireActiveOptions): EventHandler<EventHandlerRequest, Promise<undefined>> {
  const except = opts.except ?? [];
  return defineEventHandler(async (event) => {
    // The path h3 and Nitro route on, as @tskit/express matches `req.path`.
    const path = event.path.split('?')[0];
    if (except.some((p) => (typeof p === 'string' ? path.startsWith(p) : p.test(path)))) return undefined;
    const user = await opts.getUser(event);
    if (!user) return undefined;
    const t = await resolve(ts);
    if (await t.isActive(t.ref(t.userEntity, user.id))) return undefined;
    throw opts.onBlocked ? await opts.onBlocked(event) : createError({ statusCode: 403, statusMessage: 'Your account is suspended.' });
  });
}
