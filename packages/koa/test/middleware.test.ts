import { Agent, request as httpRequest, type Server } from 'node:http';
import { connect as http2Connect, createServer as createHttp2Server } from 'node:http2';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';

import Koa from 'koa';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createFetchHandler } from '@tskit/core';
import { type KoaContext, requireActive, respond, tskitMiddleware } from '@tskit/koa';
import { createUiServer } from '@tskit/ui/serve';

import { actionBody, deliver, makeApp, signBody } from '../../core/test/harness.js';

type Ctx = KoaContext & { state: { user?: { id: string } }; get(field: string): string; request: { body?: unknown } };

const app = await makeApp();
for (const id of ['u_q', 'u_sus', 'u_sus2']) app.db.users.set(id, { username: id });

/** Reads the session user from `x-user` into `ctx.state`, as an app's auth middleware would. */
const session = async (ctx: Ctx, next: () => Promise<unknown>) => {
  const id = ctx.get('x-user');
  ctx.state.user = id ? { id } : undefined;
  await next();
};
const getUser = (ctx: Ctx) => ctx.state.user;

async function listen(web: Koa): Promise<{ url: string; close: () => Promise<unknown> }> {
  const server: Server = web.listen(0);
  await new Promise((r) => server.once('listening', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(r)) };
}

let base = '';
let close: () => Promise<unknown>;
/** What the app's own route after the middleware saw: path and raw body. */
let reachedApp: { path: string; body: string } | undefined;
/** `reachedApp`, read through a call so TypeScript doesn't narrow it to its last assignment. */
const seenByApp = () => reachedApp;
/** Called with each finished request's path and status, as the outermost middleware sees them. */
let onDone: ((path: string, status: number) => void) | undefined;
/** Called with each request's path as it reaches the outermost middleware. */
let onStart: ((path: string) => void) | undefined;

beforeAll(async () => {
  const web = new Koa();
  web.use(async (ctx, next) => {
    onStart?.(ctx.path);
    await next();
    onDone?.(ctx.path, ctx.status);
  });
  web.use(session);
  web.use(tskitMiddleware<Ctx>(app.ts, { getUser }));
  web.use(async (ctx: Ctx, next) => {
    if (ctx.path !== '/posts') return next();
    await requireActive<Ctx>(app.ts, { getUser })(ctx, async () => {
      ctx.status = 201;
    });
  });
  web.use(async (ctx: Ctx) => {
    const chunks: Buffer[] = [];
    for await (const chunk of ctx.req) chunks.push(chunk as Buffer);
    reachedApp = { path: ctx.path, body: Buffer.concat(chunks).toString() };
    ctx.status = 404;
    ctx.body = 'app 404';
  });
  ({ url: base, close } = await listen(web));
});
afterAll(async () => {
  await close();
  await app.ts.close();
});

/** `fetch`, with `json()` typed loosely for assertions. */
const call = (path: string, init: { method?: string; user?: string; body?: unknown; raw?: RequestInit['body']; headers?: Record<string, string> } = {}): Promise<Omit<Response, 'json'> & { json(): Promise<any> }> =>
  fetch(`${base}${path}`, {
    method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(init.user ? { 'x-user': init.user } : {}), ...init.headers },
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });

/** A request to `url` as sent, unnormalized: repeated headers, dot segments and any method. */
function rawRequest(url: string, path: string, init: { method?: string; headers?: Record<string, string | string[]>; body?: string; agent?: Agent } = {}) {
  const { hostname, port } = new URL(url);
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = httpRequest({ hostname, port, path, method: init.method ?? 'GET', headers: init.headers, agent: init.agent }, (r) => {
      let body = '';
      r.setEncoding('utf8');
      r.on('data', (c) => (body += c)).on('end', () => resolve({ status: r.statusCode!, headers: r.headers, body }));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}
const rawCall = (path: string, init: Parameters<typeof rawRequest>[2] = {}) => rawRequest(base, path, init);

describe('tskitMiddleware: webhook', () => {
  it('verifies webhooks against the raw body', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true });
    expect((await call('/tskit/webhook', { raw: body })).status).toBe(401);
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(`${body}\n`) } })).status).toBe(401);
    const ok = await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body), 'content-type': 'text/plain' } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await ok.json()).toMatchObject({ ok: true, outcome: 'applied warn' });
  });

  it('passes the Coop-Delivery-Id header through for dedupe', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'c_1', typeId: 'T_comment' }, moderator: true, reason: 'delivery id' });
    const send = () => call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body), 'coop-delivery-id': 'abc-123' } });
    expect(await (await send()).json()).toMatchObject({ ok: true, outcome: 'applied warn', eventId: 'abc-123' });
    expect(await (await send()).json()).toMatchObject({ ok: true, duplicate: true, eventId: 'abc-123' });
  });

  it('takes a chunked body, and answers 413 past 1 MB whether declared or streamed', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'chunked' });
    const chunked = new Blob([body]).stream();
    const ok = await fetch(`${base}/tskit/webhook`, { method: 'POST', body: chunked, headers: { 'coop-signature': signBody(body) }, duplex: 'half' } as RequestInit);
    expect(ok.status).toBe(200);

    const big = new Uint8Array(1024 * 1024 + 1);
    const declared = await call('/tskit/webhook', { raw: big });
    expect([declared.status, await declared.json()]).toEqual([413, { error: 'Payload too large' }]);
    const streamed = await fetch(`${base}/tskit/webhook`, { method: 'POST', body: new Blob([big]).stream(), duplex: 'half' } as RequestInit);
    expect([streamed.status, await streamed.json()]).toEqual([413, { error: 'Payload too large' }]);
  });

  it('refuses other methods', async () => {
    const res = await call('/tskit/webhook');
    expect([res.status, res.headers.get('allow')]).toEqual([405, 'POST']);
  });

  it('500 saying so when a body parser read the body first', async () => {
    const web = new Koa();
    web.use(async (ctx, next) => {
      for await (const _ of ctx.req);
      await next();
    });
    web.use(tskitMiddleware(app.ts, { getUser: () => null }));
    const s = await listen(web);
    try {
      for (const path of ['/tskit/webhook', '/tskit/api/reports']) {
        const res = await fetch(`${s.url}${path}`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
        expect([res.status, await res.json()], path).toEqual([500, { error: 'request body already read: mount tskitMiddleware before any body parser' }]);
      }
      // An empty chunked body the parser read to its end is read too.
      const empty = await rawRequest(s.url, '/tskit/webhook', { method: 'POST', headers: { 'transfer-encoding': 'chunked' }, body: '' });
      expect([empty.status, JSON.parse(empty.body)]).toEqual([500, { error: 'request body already read: mount tskitMiddleware before any body parser' }]);
      // Requests without a body end unread, and aren't refused for it.
      expect((await fetch(`${s.url}/tskit/api/config`)).status).toBe(200);
      const noBody = await rawRequest(s.url, '/tskit/webhook', { method: 'POST', headers: { 'content-length': '0' } });
      expect(noBody.status).toBe(401);
      // A path that isn't tskit's goes to the app, read or not.
      const { hostname, port } = new URL(s.url);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        httpRequest({ hostname, port, path: '/tskit/api/../x', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => resolve(r.resume().statusCode))
          .on('error', reject)
          .end('{}');
      });
      expect(status).toBe(404);
    } finally {
      await s.close();
    }
  });
});

describe('tskitMiddleware: API', () => {
  it('requires a user for /me routes and serves config publicly', async () => {
    expect((await call('/tskit/api/me')).status).toBe(401);
    expect(await (await call('/tskit/api/config')).json()).toEqual({
      policies: [
        { key: 'spam', label: 'Spam' },
        { key: 'harassment', label: 'Bullying or harassment' },
      ],
    });
  });

  it('reports, lists and maps library errors to HTTP statuses', async () => {
    const created = await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'post:p_1', policy: 'spam', details: 'ads' } });
    expect(created.status).toBe(201);
    expect((await created.json()).report).toMatchObject({ target: 'post:p_1', statusLabel: 'Under review' });
    expect((await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'post:p_1', policy: 'spam' } })).status).toBe(409);
    expect((await call('/tskit/api/reports', { user: 'u_author', body: { target: 'post:p_1', policy: 'spam' } })).status).toBe(400);
    expect((await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'nope:1', policy: 'spam' } })).status).toBe(400);
    const mine = await (await call('/tskit/api/me/reports/', { user: 'u_rep' })).json();
    expect(mine.reports).toHaveLength(1);
  });

  it('passes the query and the undecoded path', async () => {
    const body = actionBody({ effect: 'remove', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'ads' });
    await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } });
    expect(await (await call('/tskit/api/status/post%3Ap_1', { user: 'u_author' })).json()).toMatchObject({ state: 'removed', owner: true });
    for (const reason of ['a', 'b']) {
      await deliver(app.ts, actionBody({ effect: 'warn', item: { id: 'u_q', typeId: 'T_user' }, moderator: true, reason }));
    }
    const list = await (await call('/tskit/api/me/notifications?limit=1', { user: 'u_q' })).json();
    expect(list.notifications).toHaveLength(1);
  });

  it('415 for a request not typed JSON, leaving the notifications unread', async () => {
    const user = app.ts.ref(app.ts.userEntity, 'u_csrf');
    await app.ts.notify(user, { kind: 'test', message: 'hello' });
    const unread = async () => (await (await call('/tskit/api/me/notifications', { user: 'u_csrf' })).json()).unread;
    const markRead = (init: RequestInit) => fetch(`${base}/tskit/api/me/notifications/read`, { method: 'POST', ...init, headers: { 'x-user': 'u_csrf', ...init.headers } });
    for (const init of [
      { body: 'x', headers: { 'content-type': 'text/plain' } },
      { body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } },
      { body: new Blob(['{}']) },
      {},
      { method: 'PUT' },
      { method: 'DELETE' },
      { body: new URLSearchParams({ a: '1' }) },
    ]) {
      const res = await markRead(init);
      expect(res.status, JSON.stringify(init)).toBe(415);
      expect(await res.json()).toEqual({ error: 'Send JSON: Content-Type application/json' });
    }
    expect(await unread()).toBe(1);
    expect((await markRead({ body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect(await unread()).toBe(0);
    expect((await markRead({ headers: { 'content-type': 'application/json' } })).status).toBe(200);
  });

  it('answers bad bodies as JSON with their status', async () => {
    for (const [label, res, status, error] of [
      ['invalid JSON', await call('/tskit/api/reports', { user: 'u_err', raw: '{"a":' }), 400, 'Invalid JSON'],
      ['a top-level primitive', await call('/tskit/api/reports', { user: 'u_err', raw: '"x"' }), 400, 'JSON body must be an object or array'],
      ['past 64 kB', await call('/tskit/api/reports', { user: 'u_err', body: { details: 'x'.repeat(64 * 1024) } }), 413, 'Payload too large'],
      ['an unsupported charset', await call('/tskit/api/reports', { user: 'u_err', raw: '{}', headers: { 'content-type': 'application/json; charset=iso-8859-1' } }), 415, 'unsupported charset "ISO-8859-1"'],
    ] as const) {
      expect(res.status, label).toBe(status);
      expect(res.headers.get('content-type'), label).toMatch(/^application\/json/);
      expect(await res.json(), label).toEqual({ error });
    }
  });

  it('answers 500 without details when getUser throws', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const web = new Koa();
    web.use(
      tskitMiddleware(app.ts, {
        getUser: () => {
          throw new Error('session store down');
        },
      }),
    );
    const s = await listen(web);
    try {
      const res = await fetch(`${s.url}/tskit/api/me`);
      expect([res.status, await res.json()]).toEqual([500, { error: 'Something went wrong' }]);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await s.close();
    }
  });
});

describe('tskitMiddleware: routing', () => {
  it('passes other paths on to the app with their bodies unread, and matches case-sensitively', async () => {
    for (const path of ['/posts/x', '/tskit', '/tskit/apix', '/tskit/webhooks', '/TSKIT/api/me', '/tskit/API/me', '/tskit/Webhook', '/tskit/UI/elements.js']) {
      reachedApp = undefined;
      const res = await call(path, { user: 'u_case', raw: 'hello' });
      expect([res.status, await res.text()], path).toEqual([404, 'app 404']);
      expect(reachedApp, path).toEqual({ path, body: 'hello' });
    }
  });

  it('passes on a path with dot segments, its body unread', async () => {
    const res = await rawCall('/tskit/api/../x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
    expect([res.status, res.body]).toEqual([404, 'app 404']);
    expect(reachedApp).toEqual({ path: '/tskit/api/../x', body: '{"a":1}' });
  });

  it('answers exactly the requests createFetchHandler and createUiServer answer', async () => {
    const fetchHandler = createFetchHandler(app.ts, { getUser: () => null });
    const ui = createUiServer();
    const paths = [
      '/tskit/api/config',
      '/tskit/api/config/',
      '/tskit/api',
      '/tskit/api/',
      '/tskit/apix',
      '/tskit/api/../x',
      '/x/../tskit/api/config',
      '/tskit/./api/config',
      '/tskit//api/config',
      '/tskit/%61pi/config',
      '/TSKIT/api/config',
      '/tskit/webhook',
      '/tskit/webhook/',
      '/tskit/webhook//',
      '/tskit/webhooks',
      '/tskit/Webhook',
      '/tskit/ui/elements.js',
      '/tskit/ui/',
      '/tskit/ui',
      '/tskit/UI/elements.js',
      '/tskit',
      '/',
      '//tskit/api/config',
      '/posts/x',
    ];
    for (const path of paths) {
      const request = new Request(`http://localhost${path}`);
      const expected = (await fetchHandler(request)) !== null || ui(request) !== null;
      reachedApp = undefined;
      const res = await rawCall(path);
      expect(res.body === 'app 404', path).toBe(!expected);
    }
  });

  it('405 with Allow for methods Fetch refuses; other paths still reach the app', async () => {
    for (const [path, allow] of [
      ['/tskit/webhook', 'POST'],
      ['/tskit/api/me', 'GET, HEAD, POST'],
      ['/tskit/ui/elements.js', 'GET, HEAD'],
    ]) {
      const res = await rawCall(path!, { method: 'TRACE' });
      expect([res.status, res.headers.allow, JSON.parse(res.body)], path).toEqual([405, allow, { error: 'Method not allowed' }]);
    }
    const other = await rawCall('/posts/x', { method: 'TRACE' });
    expect([other.status, other.body]).toEqual([404, 'app 404']);
  });

  it('reads Content-Type as Node does: of repeated headers, the first', async () => {
    await app.ts.notify(app.ts.ref(app.ts.userEntity, 'u_dup'), { kind: 'test', message: 'hello' });
    const markRead = (types: string[]) =>
      rawCall('/tskit/api/me/notifications/read', { method: 'POST', headers: { 'content-type': types, 'x-user': 'u_dup' }, body: '{}' });
    expect((await markRead(['text/plain', 'application/json'])).status).toBe(415);
    expect((await markRead(['application/json', 'text/plain'])).status).toBe(200);
  });

  it('passes a large body on a path core does not match to the app whole, and serves the connection after', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const big = 'x'.repeat(4 * 1024 * 1024);
      reachedApp = undefined;
      const res = await rawCall('/tskit/%61pi/reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big, agent });
      expect([res.status, seenByApp()?.path, seenByApp()?.body.length]).toEqual([404, '/tskit/%61pi/reports', big.length]);
      expect((await rawCall('/tskit/api/config', { agent })).status).toBe(200);
    } finally {
      agent.destroy();
    }
  });

  it('answers the next request on a keep-alive connection after refusing a large body', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const big = 'x'.repeat(512 * 1024);
      for (const [path, type, status] of [
        // Refused before reading (415), and refused partway through the body (413, chunked).
        ['/tskit/api/me/notifications/read', 'text/plain', 415],
        ['/tskit/api/reports', 'application/json', 413],
        ['/tskit/webhook', 'application/json', 413],
      ] as const) {
        const body = path === '/tskit/webhook' ? big + big + 'x' : big;
        const headers = { 'content-type': type, 'x-user': 'u_ka', 'transfer-encoding': 'chunked' };
        expect((await rawCall(path, { method: 'POST', headers, body, agent })).status, path).toBe(status);
        const next = await rawCall('/tskit/api/config', { agent });
        expect(next.status, path).toBe(200);
      }
    } finally {
      agent.destroy();
    }
  });

  it('answers 400 without an error of its own when the client goes away mid-body, and keeps serving', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const done = new Promise<number>((resolve) => {
        onDone = (path, status) => path === '/tskit/webhook' && resolve(status);
      });
      const { hostname, port } = new URL(base);
      const req = httpRequest({ hostname, port, path: '/tskit/webhook', method: 'POST', headers: { 'content-length': '1000' } });
      req.on('error', () => {});
      // Gone once the server has the request, so the handler is reading when the body breaks off.
      onStart = (path) => path === '/tskit/webhook' && setImmediate(() => req.destroy());
      req.write('x'.repeat(10));
      expect(await done).toBe(400);
      // Koa itself logs the aborted response (its default 'error' listener); tskit logs nothing.
      expect(log.mock.calls.filter(([first]) => String(first).startsWith('[tskit'))).toEqual([]);
      expect((await call('/tskit/api/config')).status).toBe(200);
    } finally {
      onDone = undefined;
      onStart = undefined;
      log.mockRestore();
    }
  });
});

describe('tskitMiddleware: UI bundle', () => {
  it('serves elements.js with an ETag, HEAD without the body, and 404 for other names', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const text = await res.text();
    expect(text).toContain('customElements.define');
    const etag = res.headers.get('etag')!;
    const notModified = await rawCall('/tskit/ui/elements.js', { headers: { 'if-none-match': etag } });
    expect([notModified.status, notModified.headers.etag, notModified.headers['content-type'], notModified.body]).toEqual([304, etag, undefined, '']);

    const head = await call('/tskit/ui/elements.js', { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([200, String(Buffer.byteLength(text)), '']);

    expect((await call('/tskit/ui/nope.js')).status).toBe(404);
    expect((await call('/tskit/ui/%2e%2e/package.json')).status).toBe(404);
    expect((await call('/tskit/ui/elements.js', { method: 'POST', raw: '{}' })).status).toBe(405);
  });
});

describe('respond', () => {
  it('writes status, headers, every Set-Cookie and the body to ctx', async () => {
    const web = new Koa();
    web.use((ctx) => {
      const headers = new Headers({ 'content-type': 'application/json', 'x-a': '1' });
      headers.append('set-cookie', 'a=1; Path=/');
      headers.append('set-cookie', 'b=2; Path=/');
      return respond(ctx, new Response('{"ok":true}', { status: 201, headers }));
    });
    const s = await listen(web);
    try {
      const res = await fetch(s.url);
      expect([res.status, res.headers.get('content-type'), res.headers.get('x-a'), res.headers.getSetCookie(), await res.text()]).toEqual([
        201,
        'application/json',
        '1',
        ['a=1; Path=/', 'b=2; Path=/'],
        '{"ok":true}',
      ]);
    } finally {
      await s.close();
    }
  });
});

describe('respond: bodiless responses', () => {
  it('keeps the status of a response without a body, and sends no body or Content-Type for it', async () => {
    const web = new Koa();
    web.use((ctx) => {
      const status = Number(ctx.query.status);
      // Typed JSON upstream, as an API's middleware might.
      if (ctx.query.typed) ctx.type = 'json';
      const headers: Record<string, string> = status === 302 ? { location: '/next' } : { 'content-type': 'application/json' };
      return respond(ctx, new Response(null, { status, headers }));
    });
    const s = await listen(web);
    try {
      for (const query of ['', '&typed=1']) {
        for (const status of [200, 201, 204, 302, 304]) {
          const res = await rawRequest(s.url, `/?status=${status}${query}`);
          expect([res.status, res.body, res.headers['content-type']], `${status}${query}`).toEqual([status, '', undefined]);
          if (status === 302) expect(res.headers.location).toBe('/next');
        }
      }
    } finally {
      await s.close();
    }
  });
});

describe('tskitMiddleware over HTTP/2', () => {
  function* chunks(total: number) {
    for (let sent = 0; sent < total; sent += 64 * 1024) yield Buffer.alloc(Math.min(64 * 1024, total - sent));
  }

  it('serves the API and webhook, passes other requests on, and ends streams whose body it left unread', async () => {
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on('warning', onWarning);
    const web = new Koa();
    const statuses = new Map<string, number>();
    web.use(async (ctx, next) => {
      await next();
      statuses.set(ctx.path, ctx.status);
    });
    web.use(tskitMiddleware(app.ts, { getUser: () => ({ id: 'u_h2' }) }));
    // The app reads what tskit passes on, and says how much it got.
    web.use(async (ctx) => {
      let size = 0;
      for await (const chunk of ctx.req) size += (chunk as Buffer).length;
      ctx.body = size ? `app ${size}` : 'app';
    });
    const server = createHttp2Server(web.callback());
    await new Promise<void>((r) => server.listen(0, r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const session = http2Connect(url);
    session.on('error', () => {});
    /**
     * Resolves when the stream closes, or after 3 s with `closed: false`. `body` is written at
     * once, or is a byte count to send in 64 kB chunks, with backpressure.
     */
    const h2 = (headers: Record<string, string>, body?: string | Buffer | number) =>
      new Promise<{ status: number; body: string; closed: boolean }>((resolve) => {
        const stream = session.request(headers);
        let status = 0;
        let text = '';
        stream.setEncoding('utf8');
        stream.on('response', (h) => (status = Number(h[':status'])));
        stream.on('data', (c) => (text += c));
        stream.on('error', () => {});
        const timer = setTimeout(() => resolve({ status, body: text, closed: false }), 3000);
        stream.on('close', () => {
          clearTimeout(timer);
          resolve({ status, body: text, closed: true });
        });
        if (typeof body === 'number') Readable.from(chunks(body)).pipe(stream);
        else stream.end(body);
      });
    try {
      expect(await h2({ ':path': '/tskit/api/me' })).toMatchObject({ status: 200, closed: true });
      const signed = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'h2' });
      const hook = await h2({ ':method': 'POST', ':path': '/tskit/webhook', 'coop-signature': signBody(signed) }, signed);
      expect([hook.status, JSON.parse(hook.body)]).toMatchObject([200, { ok: true }]);
      expect((await h2({ ':method': 'POST', ':path': '/tskit/api/reports', 'content-type': 'application/json' }, '{"a":')).status).toBe(400);
      expect(await h2({ ':path': '/other' })).toEqual({ status: 200, body: 'app', closed: true });

      const big = 4 * 1024 * 1024;
      const tooLarge = JSON.stringify({ error: 'Payload too large' });
      for (const [label, headers] of [
        ['api', { ':path': '/tskit/api/reports' }],
        ['api with content-length', { ':path': '/tskit/api/reports', 'content-length': String(big) }],
        ['webhook', { ':path': '/tskit/webhook' }],
        ['webhook with content-length', { ':path': '/tskit/webhook', 'content-length': String(big) }],
      ] as const) {
        const res = await h2({ ':method': 'POST', 'content-type': 'application/json', ...headers }, big);
        expect(res, label).toEqual({ status: 413, body: tooLarge, closed: true });
      }
      // Refused unread (415, and a 405 on the bundle), the body is dropped too.
      expect(await h2({ ':method': 'POST', ':path': '/tskit/api/reports', 'content-type': 'text/plain' }, big)).toMatchObject({ status: 415, closed: true });
      expect(await h2({ ':method': 'POST', ':path': '/tskit/ui/elements.js' }, big)).toMatchObject({ status: 405, closed: true });
      // Not tskit's in core's eyes (it matches the undecoded path): the body reaches the app whole.
      expect(await h2({ ':method': 'POST', ':path': '/tskit/%61pi/reports', 'content-type': 'application/json' }, big)).toEqual({
        status: 200,
        body: `app ${big}`,
        closed: true,
      });
      // A client that resets the stream mid-body: a 400, not a truncated body taken as complete
      // (which the webhook would answer 401, its signature not matching).
      const signedBig = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'x'.repeat(200_000) });
      await new Promise<void>((resolve) => {
        const stream = session.request({ ':method': 'POST', ':path': '/tskit/webhook', 'coop-signature': signBody(signedBig) });
        stream.on('error', () => {});
        stream.write(signedBig.slice(0, 100_000), () => setTimeout(() => stream.destroy(), 50));
        stream.on('close', () => resolve());
      });
      await vi.waitFor(() => expect(statuses.get('/tskit/webhook')).toBe(400));
      // A client that hands Node the whole body at once keeps it buffered until it's sent: three
      // such streams reset (rather than read to the end) would make its session refuse new ones.
      for (let i = 0; i < 3; i++) {
        const res = await h2({ ':method': 'POST', ':path': '/tskit/webhook', 'content-type': 'application/json' }, Buffer.alloc(big));
        expect(res, `whole body ${i}`).toEqual({ status: 413, body: tooLarge, closed: true });
      }
      expect(await h2({ ':path': '/tskit/api/config' })).toMatchObject({ status: 200, closed: true });
      expect(warnings.map(String)).toEqual([]);

      // Past 16 MiB discarded, the server closes the connection rather than read on.
      const huge = await h2({ ':method': 'POST', ':path': '/tskit/webhook', 'content-type': 'application/json' }, 24 * 1024 * 1024);
      expect(huge.closed).toBe(true);
      const sessionClosed = session.destroyed || (await Promise.race([once(session, 'close').then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]));
      expect(sessionClosed).toBe(true);
      const fresh = http2Connect(url);
      fresh.on('error', () => {});
      try {
        const status = await new Promise((resolve) => {
          const stream = fresh.request({ ':path': '/tskit/api/config' });
          stream.on('response', (h) => resolve(h[':status']));
          stream.on('error', () => resolve(0));
          stream.end();
        });
        expect(status).toBe(200);
      } finally {
        fresh.destroy();
      }
    } finally {
      process.off('warning', onWarning);
      session.destroy();
      await new Promise((r) => server.close(r));
    }
  });
});

describe("Koa's own types", () => {
  it('take tskitMiddleware and requireActive on a typed context (checked by pnpm lint)', async () => {
    type State = { user?: { id: string } };
    const web = new Koa<State>();
    web.use(async (ctx, next) => {
      ctx.state.user = { id: ctx.get('x-user') };
      await next();
    });
    const getUser = (ctx: Koa.ParameterizedContext<State>) => ctx.state.user;
    const middleware: Koa.Middleware<State> = tskitMiddleware(app.ts, { getUser });
    web.use(middleware);
    web.use(requireActive(app.ts, { getUser, onBlocked: (ctx) => ctx.redirect('/account') }));
    web.use((ctx) => {
      ctx.body = 'ok';
    });
    const s = await listen(web);
    try {
      expect((await fetch(`${s.url}/tskit/api/me`, { headers: { 'x-user': 'u_types' } })).status).toBe(200);
      expect(await (await fetch(`${s.url}/posts`, { headers: { 'x-user': 'u_types' } })).text()).toBe('ok');
    } finally {
      await s.close();
    }
  });
});

describe('tskitMiddleware basePath', () => {
  async function mount(basePath: string) {
    const web = new Koa();
    web.use(tskitMiddleware(app.ts, { getUser: () => ({ id: 'u_base' }), basePath }));
    const s = await listen(web);
    return { get: async (path: string) => (await fetch(`${s.url}${path}`)).status, close: s.close };
  }

  it('normalizes basePath as createFetchHandler does', async () => {
    for (const [basePath, mounted] of [
      ['mod', '/mod'],
      ['/mod', '/mod'],
      ['//mod//', '/mod'],
      ['/', ''],
      ['/my app/ü', '/my%20app/%C3%BC'],
    ]) {
      const m = await mount(basePath!);
      try {
        expect(await m.get(`${mounted}/api/me`), basePath).toBe(200);
        expect(await m.get(`${mounted}/api/me/`), basePath).toBe(200);
        expect(await m.get(`${mounted}/ui/elements.js`), basePath).toBe(200);
        if (mounted) expect(await m.get('/api/me'), basePath).toBe(404);
      } finally {
        await m.close();
      }
    }
  });

  it('throws at creation for a basePath no request path can match', () => {
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a\\b']) {
      expect(() => tskitMiddleware(app.ts, { getUser: () => null, basePath }), basePath).toThrow(/basePath/);
    }
  });
});

describe('requireActive', () => {
  it('blocks suspended users; others and anonymous requests pass', async () => {
    await deliver(app.ts, actionBody({ effect: 'suspend', item: { id: 'u_sus', typeId: 'T_user' }, moderator: true }));
    const blocked = await call('/posts', { user: 'u_sus', body: {} });
    expect([blocked.status, await blocked.text()]).toEqual([403, 'Your account is suspended.']);
    expect((await call('/posts', { user: 'u_ok', body: {} })).status).toBe(201);
    expect((await call('/posts', { body: {} })).status).toBe(201);
    // The API stays open to them, so they can appeal.
    expect(await (await call('/tskit/api/me', { user: 'u_sus' })).json()).toMatchObject({ active: false });
  });

  it('takes except paths and onBlocked', async () => {
    await deliver(app.ts, actionBody({ effect: 'suspend', item: { id: 'u_sus2', typeId: 'T_user' }, moderator: true }));
    const web = new Koa();
    web.use(session);
    web.use(
      requireActive<Ctx>(app.ts, {
        getUser,
        except: ['/account', /^\/appeals\//],
        onBlocked: (ctx) => {
          ctx.status = 302;
          ctx.set('location', '/account');
        },
      }),
    );
    web.use((ctx) => {
      ctx.body = 'ok';
    });
    const s = await listen(web);
    try {
      const get = (path: string) => fetch(`${s.url}${path}`, { headers: { 'x-user': 'u_sus2' }, redirect: 'manual' });
      expect((await get('/account/settings')).status).toBe(200);
      expect((await get('/appeals/1')).status).toBe(200);
      const res = await get('/posts');
      expect([res.status, res.headers.get('location')]).toEqual([302, '/account']);
      // `except` matches the path as sent: dot segments, encoded or not, don't reach an exempt prefix.
      for (const path of ['/posts/../account', '/posts/%2e%2e/account', '/posts/%2E%2E/account']) {
        const raw = await rawRequest(s.url, path, { method: 'POST', headers: { 'x-user': 'u_sus2' } });
        expect([raw.status, raw.headers.location], path).toEqual([302, '/account']);
      }
    } finally {
      await s.close();
    }
  });
});
