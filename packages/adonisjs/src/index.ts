import { Readable } from 'node:stream';

import type { HttpContext, Router } from '@adonisjs/core/http';
import type { MiddlewareFn } from '@adonisjs/core/types/http';
import { type AnyTrustSafety, createFetchHandler, normalizeBasePath } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';

import { markUnparsed } from './unparsed.js';

/** A normalized `basePath` as Adonis matches request paths: decoded by `decodeURI`, but for `%25`. */
function asRoutePath(base: string, basePath: string | undefined): string {
  let route: string;
  try {
    route = decodeURI(base.replaceAll('%25', '%2525'));
  } catch {
    throw new TypeError(`basePath ${JSON.stringify(basePath)} can't match a request path`);
  }
  if (route.split('/').some((segment) => segment.startsWith(':') || segment.startsWith('*'))) {
    throw new TypeError(`basePath ${JSON.stringify(basePath)} has a segment Adonis reads as a parameter or wildcard`);
  }
  return route;
}

export type GetUser = (ctx: HttpContext) => { id: string } | null | undefined | Promise<{ id: string } | null | undefined>;

export interface TskitRoutesOptions {
  /** Your auth: who is making this request (e.g. `ctx.auth.user`). Every `{basePath}/api` route authorizes against it. */
  getUser: GetUser;
  /**
   * Mount point. Default `/tskit`. Normalized as `createFetchHandler` does: a leading slash is
   * added and trailing ones dropped; a value no request path can match throws here, and so does
   * one with a segment Adonis reads as a parameter or wildcard (starting with `:` or `*`).
   */
  basePath?: string;
}

/** The request as a Fetch `Request` whose body streams from Node's, for `createFetchHandler`. */
function toFetchRequest(ctx: HttpContext): Request {
  const req = ctx.request.request;
  const headers = new Headers();
  for (const [name, values] of Object.entries(req.headersDistinct)) for (const value of values ?? []) headers.append(name, value);
  const method = req.method ?? 'GET';
  const body = method === 'GET' || method === 'HEAD' ? null : (Readable.toWeb(req) as ReadableStream<Uint8Array>);
  // `req.url` is a path: `//host/x` is the path `//host/x`, not a URL.
  return new Request(`http://localhost${req.url ?? '/'}`, { method, headers, body, duplex: 'half' } as RequestInit);
}

/** Writes a Fetch `Response` through Adonis's response. */
async function send(ctx: HttpContext, res: Response) {
  ctx.response.status(res.status);
  res.headers.forEach((value, name) => ctx.response.header(name, value));
  // A body left unread (past a limit, or refused): close the connection after answering, rather
  // than leave the client and the next request on it waiting behind the rest of it.
  if (!ctx.request.request.complete) ctx.response.header('connection', 'close');
  if (res.body) ctx.response.send(Buffer.from(await res.arrayBuffer()));
}

/**
 * Registers tskit's routes on Adonis's router, in a group it returns:
 *   POST {basePath}/webhook         every Coop callback (raw body, signature verified)
 *   {basePath}/api, {basePath}/api/*  JSON API for the UI components (`ts.http`)
 *   GET  {basePath}/ui/*            the Web Components bundle (`elements.js` and its imports)
 * They read the request body themselves: register `@tskit/adonisjs/bodyparser_middleware` in
 * `router.use()` in place of `@adonisjs/core/bodyparser_middleware`, which then skips them. Bodies,
 * limits, the 415 for writes not typed JSON and errors are `createFetchHandler`'s.
 */
export function tskitRoutes(router: Router, ts: AnyTrustSafety, opts: TskitRoutesOptions) {
  const base = normalizeBasePath(opts.basePath);
  const route = asRoutePath(base, opts.basePath);
  const fetchHandler = createFetchHandler<HttpContext>(ts, { getUser: (_request, ctx) => opts.getUser(ctx), basePath: base });
  const uiServer = createUiServer({ basePath: base });

  const handle = markUnparsed(async (ctx: HttpContext) => {
    const req = ctx.request.request;
    // Something read the body: the webhook's signature is over its exact bytes, and the API's limits count them.
    if (req.readableDidRead) {
      return ctx.response.status(500).json({ error: 'request body already read: skip the bodyparser on tskit routes (@tskit/adonisjs/bodyparser_middleware)' });
    }
    const res = await fetchHandler(toFetchRequest(ctx), ctx);
    if (!res) return ctx.response.status(404).json({ error: 'Not found' });
    await send(ctx, res);
  });
  const ui = async (ctx: HttpContext) => {
    const res = uiServer(toFetchRequest(ctx));
    if (!res) return ctx.response.status(404).send('Not found');
    await send(ctx, res);
  };

  return router.group(() => {
    router.any(`${route}/webhook`, handle);
    router.any(`${route}/api`, handle);
    router.any(`${route}/api/*`, handle);
    router.get(`${route}/ui/*`, ui);
  });
}

export interface RequireActiveOptions {
  getUser: GetUser;
  /**
   * Answers a suspended user. What it returns is the response body, as a route handler's is, with
   * status 403 unless it sets one. Default: `Your account is suspended.` as text.
   */
  onBlocked?: (ctx: HttpContext) => unknown;
}

/** Route middleware that blocks suspended users: `.use(requireActive(ts, { getUser }))` on a route or group. */
export function requireActive(ts: AnyTrustSafety, opts: RequireActiveOptions): MiddlewareFn {
  return async (ctx, next) => {
    const user = await opts.getUser(ctx);
    if (!user || (await ts.isActive(ts.ref(ts.userEntity, user.id)))) return next();
    if (!opts.onBlocked) return ctx.response.status(403).type('text/plain').send('Your account is suspended.');
    const body = await opts.onBlocked(ctx);
    // 403 unless onBlocked set a status (e.g. with `response.redirect()`).
    ctx.response.safeStatus(403);
    if (body !== undefined && body !== ctx.response && !ctx.response.hasLazyBody) ctx.response.send(body);
  };
}
