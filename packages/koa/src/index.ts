import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

import { type AnyTrustSafety, createFetchHandler, normalizeBasePath } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';

/**
 * The part of Koa's `ctx` this package uses. Typed structurally rather than from `@types/koa`, so
 * any Koa context (with your `state` and extensions) fits; `getUser` receives yours as it is.
 */
export interface KoaContext {
  req: IncomingMessage;
  method: string;
  path: string;
  search: string;
  status: number;
  body: unknown;
  set(field: string, value: string): void;
}

export type KoaNext = () => Promise<unknown>;
export type KoaMiddleware<Ctx extends KoaContext = KoaContext> = (ctx: Ctx, next: KoaNext) => Promise<unknown>;

export type GetUser<Ctx extends KoaContext = KoaContext> = (ctx: Ctx) => { id: string } | null | undefined | Promise<{ id: string } | null | undefined>;

export interface MiddlewareOptions<Ctx extends KoaContext = KoaContext> {
  /** Your auth: who is making this request (e.g. `ctx.state.user`). Every `{basePath}/api` route authorizes against it. */
  getUser: GetUser<Ctx>;
  /**
   * Mount point. Default `/tskit`. Normalized as `createFetchHandler` does: a leading slash is
   * added and trailing ones dropped; a value no request path can match throws here.
   */
  basePath?: string;
}

/**
 * `req` as a stream that reads nothing until its first read, so a request the handler passes on
 * reaches `next` with its body unread. Read with backpressure (`Readable.toWeb`).
 */
function lazyBody(req: IncomingMessage): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= (Readable.toWeb(req) as ReadableStream<Uint8Array>).getReader();
        const r = await reader.read();
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/** The request as a Fetch `Request`. */
function toRequest(ctx: KoaContext, method: string): Request {
  const headers = new Headers();
  const raw = ctx.req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) headers.append(raw[i], raw[i + 1]);
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(`http://localhost${ctx.path}${ctx.search}`, {
    method,
    headers,
    body: hasBody ? lazyBody(ctx.req) : null,
    duplex: 'half',
  } as RequestInit);
}

async function send(ctx: KoaContext, response: Response): Promise<void> {
  ctx.status = response.status;
  response.headers.forEach((value, name) => ctx.set(name, value));
  ctx.body = response.body ? Buffer.from(await response.arrayBuffer()) : null;
}

const jsonError = (ctx: KoaContext, status: number, error: string) => {
  ctx.status = status;
  ctx.body = { error };
};

/**
 * `app.use(tskitMiddleware(ts, { getUser }))`, before any body parser:
 *   POST {base}/webhook        every Coop callback (exact raw bytes, at most 1 MB)
 *   {base}/api/*               JSON API for the UI components (`ts.http`), JSON bodies at most 64 kB
 *   GET  {base}/ui/elements.js the Web Components bundle
 * Other requests pass to `next`. The webhook and API are `createFetchHandler`'s, the bundle
 * `createUiServer`'s, so paths, limits, the 415 rule and errors are theirs.
 */
export function tskitMiddleware<Ctx extends KoaContext = KoaContext>(ts: AnyTrustSafety, opts: MiddlewareOptions<Ctx>): KoaMiddleware<Ctx> {
  const base = normalizeBasePath(opts.basePath);
  const fetchHandler = createFetchHandler<Ctx>(ts, { basePath: opts.basePath, getUser: (_request, ctx) => opts.getUser(ctx) });
  const ui = createUiServer({ basePath: opts.basePath });
  const webhookPath = `${base}/webhook`;
  const apiPath = `${base}/api`;
  const uiPrefix = `${base}/ui/`;

  return async (ctx, next) => {
    const path = ctx.path;
    const isUi = path.startsWith(uiPrefix);
    if (!isUi && path.replace(/\/+$/, '') !== webhookPath && path !== apiPath && !path.startsWith(`${apiPath}/`)) return next();
    const method = ctx.method.toUpperCase();
    if (!isUi && method !== 'GET' && method !== 'HEAD' && ctx.req.readableDidRead) {
      return jsonError(ctx, 500, 'request body already read: mount tskitMiddleware before any body parser');
    }
    let request: Request;
    try {
      // The bundle is asked for HEAD as a GET, so Koa sends the real content-length and drops the body.
      request = toRequest(ctx, isUi && method === 'HEAD' ? 'GET' : method);
    } catch {
      // A method Fetch refuses (CONNECT, TRACE).
      return jsonError(ctx, 405, 'Method not allowed');
    }
    if (isUi) {
      const response = ui(request);
      return response ? send(ctx, response) : next();
    }
    // null for a path the URL parser reads differently (dot segments): the app's to answer.
    const response = await fetchHandler(request, ctx);
    return response ? send(ctx, response) : next();
  };
}

export interface RequireActiveOptions<Ctx extends KoaContext = KoaContext> {
  getUser: GetUser<Ctx>;
  /** Paths suspended users can still use (e.g. account and appeal pages). Strings match as prefixes. */
  except?: (string | RegExp)[];
  /** Answers a suspended user's request. Default: 403, `Your account is suspended.` */
  onBlocked?: (ctx: Ctx) => unknown;
}

/** Blocks suspended users. Use per route, or app-wide with `except` for account and appeal routes. */
export function requireActive<Ctx extends KoaContext = KoaContext>(ts: AnyTrustSafety, opts: RequireActiveOptions<Ctx>): KoaMiddleware<Ctx> {
  const except = opts.except ?? [];
  return async (ctx, next) => {
    if (except.some((p) => (typeof p === 'string' ? ctx.path.startsWith(p) : p.test(ctx.path)))) {
      await next();
      return;
    }
    const user = await opts.getUser(ctx);
    if (!user || (await ts.isActive(ts.ref(ts.userEntity, user.id)))) {
      await next();
      return;
    }
    if (opts.onBlocked) {
      await opts.onBlocked(ctx);
      return;
    }
    ctx.status = 403;
    ctx.set('content-type', 'text/plain; charset=utf-8');
    ctx.body = 'Your account is suspended.';
  };
}
