import type { IncomingMessage } from 'node:http';
import { constants as http2Constants, type Http2ServerRequest } from 'node:http2';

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
  remove(field: string): void;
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
 * Past this many bytes discarded from an HTTP/2 request's unread body, or this long discarding it
 * (Node's HTTP/2 server has no request timeout, and a client could trickle the rest for good), the
 * stream is cancelled and the session closed gracefully (see `discardBody`).
 */
const DISCARD_LIMIT = 16 * 1024 * 1024;
const DISCARD_TIMEOUT_MS = 30_000;

/** The body's sender went away before its end. */
class BodyAborted extends Error {}

interface BodyState {
  /** Something read `req` before the handler did. */
  alreadyRead: boolean;
  /** The handler started reading `req`. */
  started: boolean;
  /** The rest of `req` is being read and dropped. */
  discarding: boolean;
}

const newBodyState = (): BodyState => ({ alreadyRead: false, started: false, discarding: false });

/** The request says it has a body: chunked, or a nonzero length. A GET without one ends unread too. */
const declaresBody = (req: IncomingMessage) => req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;

/**
 * `req` as a stream that reads nothing until its first read, so a request the handler passes on
 * reaches `next` with its body unread; then a chunk per read (backpressure). If something (a body
 * parser mounted first) already read from `req`, the stream fails with `BodyAlreadyRead`. Its own
 * stream rather than `Readable.toWeb`, which can't stop keeping what it reads: see `discardBody`.
 */
function lazyBody(req: IncomingMessage, state: BodyState): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (!state.started) {
          if (req.readableDidRead || (req.readableEnded && declaresBody(req))) {
            state.alreadyRead = true;
            throw new BodyAlreadyRead();
          }
          // Ended without a body (something read it to its end): nothing more will come.
          if (req.readableEnded) return controller.close();
          state.started = true;
          let settled = false;
          const fail = (e: unknown) => {
            if (state.discarding || settled) return;
            settled = true;
            controller.error(e);
          };
          req.on('data', (chunk: Buffer) => {
            if (state.discarding) return;
            // A copy, as Readable.toWeb makes: the chunk's memory may be Node's to reuse.
            controller.enqueue(new Uint8Array(chunk));
            if ((controller.desiredSize ?? 0) <= 0) req.pause();
          });
          req.once('end', () => {
            // HTTP/2 ends a request its client reset mid-body as if complete, after 'aborted'.
            if (req.aborted) return fail(new BodyAborted('request aborted'));
            if (state.discarding || settled) return;
            settled = true;
            controller.close();
          });
          req.once('aborted', () => fail(new BodyAborted('request aborted')));
          // `on`: a client going away can make it emit more than one.
          req.on('error', fail);
        }
        req.resume();
      },
      cancel: () => discardBody(req, state),
    },
    { highWaterMark: 0 },
  );
}

/**
 * Reads the rest of a request's body and drops it. HTTP/2: what is read counts against the
 * flow-control windows, so the client can finish sending. Past `DISCARD_LIMIT` bytes or
 * `DISCARD_TIMEOUT_MS`, the stream is cancelled and the session sent a GOAWAY instead, which lets
 * the client's other streams finish (destroying the session would cut them off).
 */
function discardBody(req: IncomingMessage, state: BodyState) {
  if (state.discarding) return;
  state.discarding = true;
  req.on('error', () => {});
  if (req.httpVersionMajor < 2) {
    req.resume();
    return;
  }
  const { stream } = req as unknown as Http2ServerRequest;
  const giveUp = () => {
    if (stream.closed) return;
    stream.close(http2Constants.NGHTTP2_CANCEL);
    stream.session?.close();
  };
  const timer = setTimeout(giveUp, DISCARD_TIMEOUT_MS).unref();
  stream.once('close', () => clearTimeout(timer));
  let discarded = 0;
  req.on('data', (chunk: Buffer) => {
    discarded += chunk.length;
    if (discarded > DISCARD_LIMIT) giveUp();
  });
  req.resume();
}

/**
 * After answering a request whose body is left unread (past a limit, or refused), stop waiting
 * for the rest. HTTP/1.1: a body never read Node discards itself; one read partway stays paused,
 * and kept open, the connection's next request would never be answered, so `Connection: close`.
 * HTTP/2 has no such header, and a stream whose body is unread stays half-closed for good. A
 * RST_STREAM would end it, but a client that handed Node its whole body at once keeps it buffered
 * for the reset stream, and after a few its session refuses new ones (ENHANCE_YOUR_CALM, Node's
 * `maxSessionMemory`). So the rest is read and dropped, up to `DISCARD_LIMIT`.
 * A request passed on to `next` is not touched: its body is the app's to read or leave.
 */
function endUnreadBody(ctx: KoaContext, state: BodyState) {
  const req = ctx.req;
  if (req.readableEnded) return;
  if (req.httpVersionMajor >= 2) discardBody(req, state);
  else if (state.started && !req.complete) ctx.set('connection', 'close');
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
function toRequest(ctx: KoaContext, method: string, state: BodyState = newBodyState()): Request {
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
  // Koa turns a null body into a 204, so it is set first, and the status after; Koa then sends no
  // body, Content-Type or Content-Length for it.
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : null;
  if (!body) {
    // Typed JSON (by this response or anything upstream), Koa would send the text `null`.
    ctx.remove('content-type');
    ctx.body = null;
  }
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
      const state = newBodyState();
      let allow = 'GET, HEAD';
      if (!isUi) {
        const probe = await fetchHandler(new Request(`http://localhost${ctx.path}${ctx.search}`, { method: 'OPTIONS' }), ctx);
        if (!probe) return next();
        allow = probe.headers.get('allow') ?? API_METHODS;
      }
      endUnreadBody(ctx, state);
      return jsonError(ctx, 405, 'Method not allowed', allow);
    }

    const state = newBodyState();
    if (isUi) {
      // HEAD is asked as a GET, so Koa sends the real Content-Length and drops the body.
      const response = ui(toRequest(ctx, method === 'HEAD' ? 'GET' : method, state))!;
      endUnreadBody(ctx, state);
      return respond(ctx, response);
    }
    const response = await fetchHandler(toRequest(ctx, method, state), ctx);
    if (state.alreadyRead) return jsonError(ctx, 500, 'request body already read: mount tskitMiddleware before any body parser');
    if (!response) return next();
    endUnreadBody(ctx, state);
    return respond(ctx, response);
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
