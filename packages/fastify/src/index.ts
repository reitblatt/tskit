import { constants as http2, type Http2ServerRequest } from 'node:http2';
import { Readable } from 'node:stream';

import { type AnyTrustSafety, createFetchHandler, normalizeBasePath } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';
import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

type MaybePromise<T> = T | Promise<T>;

export type GetUser = (request: FastifyRequest) => MaybePromise<{ id: string } | null | undefined>;

export interface TskitPluginOptions {
  ts: AnyTrustSafety;
  /** Your auth: who is making this request. Every `{basePath}/api` route authorizes against it. */
  getUser: GetUser;
  /**
   * Mount point. Default `/tskit`. Normalized as `createFetchHandler` does: a leading slash is
   * added and trailing ones dropped. One no request path can match, or that Fastify can't route
   * as literal text (`*`, or a percent-encoded reserved character such as `%2F`), throws at
   * registration.
   */
  basePath?: string;
}

/** The request's path and query as sent, undecoded. */
const targetOf = (request: FastifyRequest) => request.url.replace(/#.*$/s, '');
/** The request's path as sent, undecoded. */
const pathOf = (request: FastifyRequest) => targetOf(request).replace(/\?.*$/s, '');

/**
 * A normalized `basePath` as a Fastify route: decoded, as the router matches request paths, with
 * `:` escaped. Throws for one the router can't match as literal text: a `*`, or a percent-encoded
 * reserved character, which the router compares encoded in some request paths and decoded in others.
 */
function routePath(basePath: string): string {
  const refuse = () => new TypeError(`basePath ${JSON.stringify(basePath)} can't be a Fastify route`);
  let decoded: string;
  try {
    decoded = decodeURIComponent(basePath);
  } catch {
    throw refuse();
  }
  if (/%(?:2[346bcf]|3[abdf]|40)/i.test(basePath) || decoded.includes('*')) throw refuse();
  return decoded.replaceAll(':', '::');
}

/**
 * Past this many bytes discarded from an HTTP/2 request's unread body, the stream is cancelled and
 * the session closed gracefully (GOAWAY), as an HTTP/1.1 connection is at once (see `endUnreadBody`).
 */
const DISCARD_LIMIT = 16 * 1024 * 1024;

interface Body {
  /** The body as a Fetch stream, read (with backpressure) only as it is read itself. */
  stream: ReadableStream<Uint8Array>;
  /** Reads and drops whatever is left. */
  discard: () => void;
}

/**
 * `payload` (the request body, after any preParsing hook's changes) as a `Body`. Its own stream
 * rather than `Readable.toWeb`, which can't stop keeping what it reads. A request the client
 * aborted errors it: HTTP/2's compatibility API ends an aborted request's body as if complete.
 */
function bodyOf(payload: Readable, raw: FastifyRequest['raw']): Body {
  let started = false;
  let discarding = false;
  let settled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const fail = (e: unknown) => {
          if (discarding || settled) return;
          settled = true;
          controller.error(e);
        };
        if (!started) {
          started = true;
          if (raw.aborted) return fail(new Error('request aborted'));
          raw.once('aborted', () => fail(new Error('request aborted')));
          payload.on('data', (chunk: Buffer | string) => {
            if (discarding || settled) return;
            // A copy: Node may reuse the memory behind its chunks.
            controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk));
            if ((controller.desiredSize ?? 0) <= 0) payload.pause();
          });
          payload.once('end', () => {
            if (raw.aborted) return fail(new Error('request aborted'));
            if (discarding || settled) return;
            settled = true;
            controller.close();
          });
          // `on`: a client going away can make it emit more than one.
          payload.on('error', fail);
        }
        payload.resume();
      },
      cancel: () => discard(),
    },
    { highWaterMark: 0 },
  );
  const discard = () => {
    if (discarding) return;
    discarding = true;
    let discarded = 0;
    payload.on('data', (chunk: Buffer | string) => {
      discarded += chunk.length;
      if (discarded <= DISCARD_LIMIT || raw.httpVersionMajor < 2) return;
      // Cancel this stream only, and let the session's other streams finish (GOAWAY).
      const { stream } = raw as unknown as Http2ServerRequest;
      if (!stream.closed) stream.close(http2.NGHTTP2_CANCEL);
      stream.session?.close();
    });
    payload.on('error', () => {});
    payload.resume();
  };
  return { stream, discard };
}

/**
 * After answering a request whose body was left unread (past a limit, refused, or on a path that
 * isn't tskit's after all), stop waiting for the rest. HTTP/1.1: `Connection: close` if the body
 * hasn't all arrived; kept open, the rest would arrive as the next request on the connection,
 * which never gets an answer. HTTP/2 has no such header, and a stream whose body is unread stays
 * half-closed and holds the session's flow-control window. A RST_STREAM would stop the upload, but
 * a client that handed Node its whole body at once keeps it buffered for the reset stream, and
 * from the third such stream its session resets new ones (ENHANCE_YOUR_CALM, Node's 10 MB
 * `maxSessionMemory`). So the rest is read and discarded, up to DISCARD_LIMIT, past which the
 * stream is cancelled and the session closed. A client trickling the rest slowly keeps its stream
 * open until the server's own timeouts end it (Fastify's `http2SessionTimeout`, Node's
 * `requestTimeout`): set them for deployments that face untrusted clients.
 */
function endUnreadBody(request: FastifyRequest, reply: FastifyReply, body: Body) {
  if (request.raw.httpVersionMajor >= 2) {
    if (!request.raw.readableEnded) body.discard();
  } else if (!request.raw.complete) {
    reply.header('connection', 'close');
  }
}

/**
 * The request's headers as Node parsed them. HTTP/2's pseudo-headers (`:path`, `:method`) aren't
 * headers to Fetch, which refuses their names.
 */
function headersOf(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.startsWith(':')) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

/** The payload the route's last preParsing hook got, and how to undo `holdContentType`. */
const held = new WeakMap<FastifyRequest, { payload: Readable; restore: () => void }>();

/**
 * Fastify answers 415 to a `Content-Type` it can't parse before any parser runs, and skips the
 * parsers for a body it thinks is empty (HTTP/2 without Content-Length or Content-Type). So the
 * request's next read of `Content-Type`, which is Fastify's body parsing when this is the route's
 * last preParsing hook, gets `application/octet-stream`, and the read puts the header back: every
 * hook sees it as sent, and every body reaches the `*` parser, unread. A hook that reads
 * `request.mediaType` before parsing makes Fastify judge the header as sent.
 */
const holdContentType = async (request: FastifyRequest, _reply: FastifyReply, payload: Readable) => {
  const { headers } = request.raw;
  const value = headers['content-type'];
  const restore = () => {
    if (value === undefined) delete headers['content-type'];
    else Object.defineProperty(headers, 'content-type', { value, writable: true, enumerable: true, configurable: true });
  };
  held.set(request, { payload, restore });
  if (request.method === 'GET' || request.method === 'HEAD') return;
  Object.defineProperty(headers, 'content-type', {
    configurable: true,
    enumerable: value !== undefined,
    get() {
      restore();
      return 'application/octet-stream';
    },
  });
};

/** Puts the header back if Fastify never read it (the reply was sent first). */
const releaseContentType = async (request: FastifyRequest) => {
  if (Object.getOwnPropertyDescriptor(request.raw.headers, 'content-type')?.get) held.get(request)?.restore();
};

/** Writes a Fetch `Response` through Fastify's `reply`: status, headers (every `Set-Cookie`) and body. */
async function send(reply: FastifyReply, response: Response): Promise<FastifyReply> {
  reply.code(response.status);
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') reply.header(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) reply.header('set-cookie', cookies);
  return reply.send(response.body ? Buffer.from(await response.arrayBuffer()) : null);
}

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/**
 * `app.register(tskitPlugin, { ts, getUser })`: an encapsulated plugin converting Fastify's
 * request to a Fetch `Request` for `createFetchHandler` and `createUiServer`:
 *   POST {base}/webhook        every Coop callback (exact raw bytes, at most 1 MB)
 *   {base}/api/*               JSON API for the UI components (`ts.http`), JSON bodies at most 64 kB
 *   GET  {base}/ui/elements.js the Web Components bundle
 * Which requests are tskit's, body limits, the 415 rule and errors are theirs: in this plugin's
 * scope Fastify neither parses bodies nor judges their `Content-Type`, and the rest of the app
 * keeps its own parsers. Under a Fastify `prefix`, the routes are `{prefix}{base}/…`; the prefix
 * must be literal text, unencoded.
 */
export const tskitPlugin: FastifyPluginAsync<TskitPluginOptions> = async (app, opts) => {
  if (/[:*%]/.test(app.prefix)) throw new TypeError(`tskitPlugin needs a literal Fastify prefix, not ${JSON.stringify(app.prefix)}`);
  const base = normalizeBasePath(opts.basePath);
  const route = routePath(base);
  // Where tskit is, as request paths spell it.
  const mounted = normalizeBasePath(app.prefix || '/') + base || '/';
  const fetchHandler = createFetchHandler<FastifyRequest>(opts.ts, { basePath: mounted, getUser: (_request, request) => opts.getUser(request) });
  const ui = createUiServer({ basePath: mounted });

  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_request, payload, done) => done(null, payload));

  // createFetchHandler answers tskit's errors itself, so these are Fastify's or the app's hooks'
  // (a malformed request, a rate limit). As Fastify does, the status is `statusCode` or `status`
  // if 400-599, else 500; a 4xx keeps its message, a 5xx is logged and answered without it.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const declared = error.statusCode ?? (error as { status?: unknown }).status;
    const status = typeof declared === 'number' && declared >= 400 && declared < 600 ? declared : 500;
    if (status < 500) return reply.code(status).send({ error: error.message });
    request.log.error({ err: error }, '[tskit]');
    return reply.code(status).send({ error: 'Something went wrong' });
  });

  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    const url = `http://localhost${targetOf(request)}`;
    const method = request.method.toUpperCase();
    if (ui(pathOf(request))) {
      // HEAD is asked as a GET, so Fastify sends the bundle's Content-Length and drops the body.
      return send(reply, ui(new Request(url, { method: method === 'HEAD' ? 'GET' : method, headers: headersOf(request) }))!);
    }
    const hasBody = method !== 'GET' && method !== 'HEAD';
    // The parser's payload: the request body after the preParsing hooks' changes.
    const payload = request.body instanceof Readable ? request.body : (held.get(request)?.payload ?? request.raw);
    const body = hasBody ? bodyOf(payload, request.raw) : null;
    const fetchRequest = new Request(url, { method, headers: headersOf(request), body: body?.stream ?? null, duplex: 'half' } as RequestInit);
    let response: Response | null = null;
    try {
      response = await fetchHandler(fetchRequest, request);
    } finally {
      // On every outcome: a body left unread (past a limit, refused, or not tskit's after all).
      if (body) endUnreadBody(request, reply, body);
    }
    return response ? send(reply, response) : reply.callNotFound();
  };
  // holdContentType must be the routes' last preParsing hook: added here, after the app's onRoute
  // hooks (which run first, and can add their own), so it is.
  app.addHook('onRoute', (routeOptions) => {
    const preParsing = routeOptions.preParsing ?? [];
    routeOptions.preParsing = [...(Array.isArray(preParsing) ? preParsing : [preParsing]), holdContentType];
    const onResponse = routeOptions.onResponse ?? [];
    routeOptions.onResponse = [...(Array.isArray(onResponse) ? onResponse : [onResponse]), releaseContentType];
  });
  // Explicit HEAD routes, so HEAD works with `exposeHeadRoutes: false` too.
  for (const path of ['/webhook', '/webhook/*', '/api', '/api/*', '/ui/*']) {
    app.route({ method: METHODS, url: `${route}${path}`, handler, exposeHeadRoute: false });
  }
};

// Fastify's name for the plugin in its errors and logs.
Object.assign(tskitPlugin, { [Symbol.for('fastify.display-name')]: 'tskit' });

export interface RequireActiveOptions {
  getUser: GetUser;
  /**
   * Paths suspended users can still use (e.g. account and appeal pages). They match the full
   * request path as sent: Fastify `prefix` included, undecoded, without the query. Strings match
   * as prefixes.
   */
  except?: (string | RegExp)[];
  /** Answers a suspended user's request; by default a 403 `Your account is suspended.` */
  onBlocked?: (request: FastifyRequest, reply: FastifyReply) => unknown;
}

/**
 * A preHandler that blocks suspended users: `{ preHandler: requireActive(ts, { getUser }) }` per
 * route, or `app.addHook('preHandler', …)` with `except` for account and appeal routes. Requests
 * without a user pass.
 */
export function requireActive(ts: AnyTrustSafety, opts: RequireActiveOptions): preHandlerAsyncHookHandler {
  const except = opts.except ?? [];
  return async (request, reply) => {
    const path = pathOf(request);
    if (except.some((p) => (typeof p === 'string' ? path.startsWith(p) : p.test(path)))) return;
    const user = await opts.getUser(request);
    if (!user || (await ts.isActive(ts.ref(ts.userEntity, String(user.id))))) return;
    if (opts.onBlocked) await opts.onBlocked(request, reply);
    else reply.code(403).type('text/plain; charset=utf-8').send('Your account is suspended.');
    return reply;
  };
}
