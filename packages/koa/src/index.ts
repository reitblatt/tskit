import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

import { type AnyTrustSafety, createFetchHandler } from '@tskit/core';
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
  set(field: string, value: string | string[]): void;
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

/** Thrown into the body stream when something read `req` before the handler did. */
class BodyAlreadyRead extends Error {}

/**
 * `req` as a stream that reads nothing until its first read, so a request the handler passes on
 * reaches `next` with its body unread. Read with backpressure (`Readable.toWeb`). If something
 * (a body parser mounted first) already read from `req`, the stream fails with `BodyAlreadyRead`.
 */
interface BodyState {
  /** Something read `req` before the handler did. */
  alreadyRead: boolean;
  /** The handler started reading `req`. */
  started: boolean;
}

/** The request says it has a body: chunked, or a nonzero length. A GET without one ends unread too. */
const declaresBody = (req: IncomingMessage) => req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;

function lazyBody(req: IncomingMessage, state: BodyState): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!reader) {
          if (req.readableDidRead || (req.readableEnded && declaresBody(req))) {
            state.alreadyRead = true;
            throw new BodyAlreadyRead();
          }
          state.started = true;
          reader = (Readable.toWeb(req) as ReadableStream<Uint8Array>).getReader();
        }
        const r = await reader.read();
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/**
 * The request's headers as Node parsed them (`req.headers`): a repeated header Node keeps once,
 * such as `content-type`, has its first value, as Express and Koa's own `ctx.get` see it. HTTP/2's
 * pseudo-headers (`:path`, `:method`) aren't headers to Fetch, which refuses their names.
 */
function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith(':')) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

/**
 * The request as a Fetch `Request`. The origin is a fixed placeholder, deliberately: core reads only
 * the path and query, so nothing here trusts the `Host` or `X-Forwarded-*` headers.
 */
function toRequest(ctx: KoaContext, method: string, state: BodyState = { alreadyRead: false, started: false }): Request {
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(`http://localhost${ctx.path}${ctx.search}`, {
    method,
    headers: headersOf(ctx.req),
    body: hasBody ? lazyBody(ctx.req, state) : null,
    duplex: 'half',
  } as RequestInit);
}

/**
 * Writes a Fetch `Response` to Koa's `ctx`: status, headers (every `Set-Cookie`) and body, so
 * middleware further up (logging, compression) sees it as any other Koa response.
 */
export async function respond(ctx: KoaContext, response: Response): Promise<void> {
  // Koa turns a null body into a 204 (or the text `null` when typed JSON), so it is set first, and
  // the status after; Koa then sends no body, Content-Type or Content-Length for it.
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : null;
  if (!body) ctx.body = null;
  ctx.status = response.status;
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') ctx.set(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) ctx.set('set-cookie', cookies);
  if (body) ctx.body = body;
}

/** Methods `new Request()` refuses (Fetch's forbidden methods). */
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);
/** What tskit's API routes take. */
const API_METHODS = 'GET, HEAD, POST';

const jsonError = (ctx: KoaContext, status: number, error: string, allow?: string) => {
  ctx.status = status;
  if (allow) ctx.set('allow', allow);
  ctx.body = { error };
};

/**
 * `app.use(tskitMiddleware(ts, { getUser }))`, before any body parser:
 *   POST {base}/webhook        every Coop callback (exact raw bytes, at most 1 MB)
 *   {base}/api/*               JSON API for the UI components (`ts.http`), JSON bodies at most 64 kB
 *   GET  {base}/ui/elements.js the Web Components bundle
 * Other requests pass to `next`, their bodies unread. Which requests are tskit's, limits, the 415
 * rule and errors are `createFetchHandler`'s and `createUiServer`'s: this only converts.
 */
export function tskitMiddleware<Ctx extends KoaContext = KoaContext>(ts: AnyTrustSafety, opts: MiddlewareOptions<Ctx>): KoaMiddleware<Ctx> {
  const fetchHandler = createFetchHandler<Ctx>(ts, { basePath: opts.basePath, getUser: (_request, ctx) => opts.getUser(ctx) });
  const ui = createUiServer({ basePath: opts.basePath });

  return async (ctx, next) => {
    // `OPTIONS *` and other targets that aren't a path.
    if (!ctx.path.startsWith('/')) return next();
    const method = ctx.method.toUpperCase();
    // The path alone says whether it is the bundle's.
    const isUi = ui(ctx.path) !== null;

    if (FORBIDDEN_METHODS.has(method)) {
      // A Request can't carry these: ask the handler with a bodiless OPTIONS whether the path is
      // tskit's (the webhook answers 405, the API refuses it unread), and answer 405 for it.
      if (isUi) return jsonError(ctx, 405, 'Method not allowed', 'GET, HEAD');
      const probe = await fetchHandler(new Request(`http://localhost${ctx.path}${ctx.search}`, { method: 'OPTIONS' }), ctx);
      if (!probe) return next();
      return jsonError(ctx, 405, 'Method not allowed', probe.headers.get('allow') ?? API_METHODS);
    }

    if (isUi) {
      // HEAD is asked as a GET, so Koa sends the real Content-Length and drops the body.
      return respond(ctx, ui(toRequest(ctx, method === 'HEAD' ? 'GET' : method))!);
    }
    const state: BodyState = { alreadyRead: false, started: false };
    const response = await fetchHandler(toRequest(ctx, method, state), ctx);
    if (state.alreadyRead) return jsonError(ctx, 500, 'request body already read: mount tskitMiddleware before any body parser');
    // A body the handler stopped reading partway (past a limit) stays paused in the stream
    // Readable.toWeb holds, so Node can't discard it to reuse the connection: close it instead.
    // A body never read at all Node discards itself. (HTTP/2 ends just the stream, and refuses the header.)
    if (state.started && !ctx.req.readableEnded && ctx.req.httpVersionMajor < 2) ctx.set('connection', 'close');
    return response ? respond(ctx, response) : next();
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
