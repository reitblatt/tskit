import { Agent, createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createApp, createError, createRouter, defineEventHandler, getHeader, type H3Event, readBody, readRawBody, setResponseHeader, toNodeListener, toWebHandler } from 'h3';
import { callNodeRequestHandler } from 'node-mock-http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { requireActive, tskitHandler } from '@tskit/nuxt';

import { actionBody, makeApp, signBody } from '../../core/test/harness.js';

const app = await makeApp();
const getUser = (event: H3Event) => {
  const id = getHeader(event, 'x-user');
  return id ? { id } : null;
};

/** An h3 app on a local port; `url` is its origin. */
async function listen(h3: ReturnType<typeof createApp>) {
  const server: Server = createServer(toNodeListener(h3));
  server.listen(0);
  await new Promise((r) => server.once('listening', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(r)) };
}

// tskit as server middleware, before the app's routes, with tskit resolved per request as a Nitro
// util would resolve it; and requireActive on one route.
let sourceCalls = 0;
let web: Awaited<ReturnType<typeof listen>>;
beforeAll(async () => {
  const h3 = createApp();
  h3.use(
    tskitHandler(async () => {
      sourceCalls++;
      return app.ts;
    }, { getUser }),
  );
  const router = createRouter();
  router.post('/echo', defineEventHandler(async (event) => ({ body: await readRawBody(event) })));
  const activeOnly = requireActive(app.ts, { getUser });
  router.post(
    '/posts',
    defineEventHandler(async (event) => {
      await activeOnly(event);
      return { ok: true };
    }),
  );
  h3.use(router);
  web = await listen(h3);
});
afterAll(async () => {
  web.server.closeAllConnections();
  await web.close();
  await app.ts.close();
});

const call = (path: string, init: { method?: string; user?: string; body?: unknown; raw?: string | Uint8Array; headers?: Record<string, string> } = {}) =>
  fetch(`${web.url}${path}`, {
    method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(init.user ? { 'x-user': init.user } : {}), ...init.headers },
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });

/**
 * POSTs `size` bytes in chunks without a content-length, then keeps the request open: a handler
 * that buffers the whole body before checking its size never answers. Resolves to the response's
 * status, connection header and body.
 */
function postUnending(path: string, size: number): Promise<{ status: number; connection?: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${web.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } });
    req.on('error', reject);
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => {
        resolve({ status: res.statusCode!, connection: res.headers.connection, body });
        req.destroy();
      });
    });
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    for (let sent = 0; sent < size; sent += chunk.length) req.write(chunk);
  });
}

/**
 * One request with `path` sent exactly as given (fetch would normalize it) and any method or
 * headers. Resolves to the status, headers and body.
 */
function rawRequest(url: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string | Buffer; agent?: Agent } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const req = httpRequest({ hostname, port, path, method: init.method ?? 'GET', headers: init.headers, agent: init.agent, setHost: !init.headers?.host });
    req.on('error', reject);
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.end(init.body);
  });
}

describe('tskitHandler', () => {
  it('verifies webhooks against the raw body and passes the delivery id', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true });
    expect((await call('/tskit/webhook', { raw: body })).status).toBe(401);
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(`${body}\n`) } })).status).toBe(401);
    const send = () => call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body), 'coop-delivery-id': 'nuxt-1' } });
    const ok = await send();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, outcome: 'applied warn', eventId: 'nuxt-1' });
    expect(await (await send()).json()).toMatchObject({ ok: true, duplicate: true, eventId: 'nuxt-1' });
    expect((await call('/tskit/webhook')).status).toBe(405);
  });

  it('answers the API as the user getUser reads from the event', async () => {
    expect((await call('/tskit/api/me')).status).toBe(401);
    expect(await (await call('/tskit/api/config')).json()).toMatchObject({ policies: [{ key: 'spam', label: 'Spam' }, { key: 'harassment' }] });
    const created = await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'post:p_1', policy: 'spam', details: 'ads' } });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { report: unknown }).report).toMatchObject({ target: 'post:p_1', statusLabel: 'Under review' });
    const mine = (await (await call('/tskit/api/me/reports?limit=5', { user: 'u_rep' })).json()) as { reports: unknown[] };
    expect(mine.reports).toHaveLength(1);
    // The undecoded path: tskit decodes the ref itself.
    expect((await call('/tskit/api/status/post%3Ap_1', { user: 'u_rep' })).status).toBe(404);
  });

  it('415 for API writes not typed JSON, without reading their bodies', async () => {
    for (const init of [{ raw: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } }, { raw: '{}', headers: { 'content-type': 'text/plain' } }, { method: 'POST', headers: { 'content-type': '' } }]) {
      const res = await call('/tskit/api/me/notifications/read', { user: 'u_csrf', ...init });
      expect(res.status, JSON.stringify(init)).toBe(415);
      expect(await res.json()).toEqual({ error: 'Send JSON: Content-Type application/json' });
    }
    expect((await call('/tskit/api/me/notifications/read', { user: 'u_csrf', raw: '{}' })).status).toBe(200);
    expect((await call('/tskit/api/me', { user: 'u_csrf', headers: { 'content-type': 'text/plain' } })).status).toBe(200);
  });

  it('answers bad bodies with JSON errors', async () => {
    for (const [label, res, status, error] of [
      ['invalid JSON', await call('/tskit/api/reports', { user: 'u_err', raw: '{"a":' }), 400, 'Invalid JSON'],
      ['a top-level primitive', await call('/tskit/api/reports', { user: 'u_err', raw: '"x"' }), 400, 'JSON body must be an object or array'],
      ['an API body past 64 kB', await call('/tskit/api/reports', { user: 'u_err', body: { details: 'x'.repeat(64 * 1024) } }), 413, 'Payload too large'],
      ['a webhook past 1 MB', await call('/tskit/webhook', { raw: new Uint8Array(1024 * 1024 + 1) }), 413, 'Payload too large'],
    ] as const) {
      expect(res.status, label).toBe(status);
      expect(res.headers.get('content-type'), label).toMatch(/^application\/json/);
      expect(await res.json(), label).toEqual({ error });
    }
  });

  it('counts chunked bodies as they stream: 413 past the limit without waiting for the end, and closes the connection', async () => {
    for (const [path, size] of [
      ['/tskit/webhook', 1024 * 1024 + 64 * 1024],
      ['/tskit/api/reports', 128 * 1024],
    ] as const) {
      const res = await postUnending(path, size);
      expect(res, path).toEqual({ status: 413, connection: 'close', body: JSON.stringify({ error: 'Payload too large' }) });
    }
  });

  it('serves the elements bundle', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(await res.text()).toContain('customElements.define');
    expect((await call('/tskit/ui/nope.js')).status).toBe(404);
    expect((await call('/tskit/ui/elements.js', { method: 'HEAD' })).status).toBe(200);
  });

  it("leaves other paths to the app: their bodies unread, tskit's source not called", async () => {
    const before = sourceCalls;
    const res = await call('/echo', { raw: 'hello' });
    expect(await res.json()).toEqual({ body: 'hello' });
    for (const path of ['/tskit', '/tskit/other', '/tskit/apix', '/TSKIT/api/me', '/tskit/API/me', '/tskit/UI/elements.js', '/tskit/Webhook']) {
      const r = await call(path, { method: 'POST', raw: '{}' });
      expect(r.status, path).toBe(404);
      expect(r.headers.get('content-type') ?? '', path).not.toMatch(/javascript/);
    }
    expect(sourceCalls).toBe(before);
  });

  it('leaves a keep-alive connection usable after answering without reading the body', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const big = Buffer.alloc(2 * 1024 * 1024, 0x20);
      for (const [path, headers] of [
        ['/tskit/api/me/notifications/read', { 'content-type': 'text/plain', 'x-user': 'u_ka' }],
        ['/tskit/webhook', { 'content-type': 'application/json', 'content-length': String(big.length) }],
      ] as const) {
        const method = path === '/tskit/webhook' ? 'PUT' : 'POST';
        const first = await rawRequest(web.url, path, { method, headers, body: big, agent });
        expect(first.status, path).toBe(path === '/tskit/webhook' ? 405 : 415);
        const second = await Promise.race([
          rawRequest(web.url, '/tskit/api/config', { agent }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`stalled after ${path}`)), 3000)),
        ]);
        expect(second.status, path).toBe(200);
      }
    } finally {
      agent.destroy();
    }
  });

  it('reuses the exact bytes h3 already read, and 500s for a body read without them', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'read first' });
    for (const [label, reader, status] of [
      ['readRawBody', (e: H3Event) => readRawBody(e), 200],
      ['readBody', (e: H3Event) => readBody(e), 200],
      [
        'the Node stream',
        async (e: H3Event) => {
          for await (const _ of e.node.req) void _;
        },
        500,
      ],
    ] as const) {
      const h3 = createApp();
      h3.use(defineEventHandler(async (e) => void (await reader(e))));
      h3.use(tskitHandler(app.ts, { getUser: () => null }));
      const s = await listen(h3);
      try {
        const res = await fetch(`${s.url}/tskit/webhook`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'coop-signature': signBody(body) } });
        expect(res.status, label).toBe(status);
        if (status === 500) expect(await res.json()).toEqual({ error: 'request body already read: put tskitHandler before anything that reads the request body' });
        else expect(await res.json(), label).toMatchObject({ ok: true });
      } finally {
        await s.close();
      }
    }
  });

  it("reads the Fetch request's body where h3 has one (Nitro's non-Node presets)", async () => {
    const h3 = createApp();
    h3.use(tskitHandler(app.ts, { getUser }));
    const handle = toWebHandler(h3);
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'web' });
    const res = await handle(new Request('http://app.test/tskit/webhook', { method: 'POST', body, headers: { 'coop-signature': signBody(body) } }));
    expect(await res.json()).toMatchObject({ ok: true, outcome: 'applied warn' });
    const read = await handle(new Request('http://app.test/tskit/api/me/notifications/read', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'x-user': 'u_web' } }));
    expect(read.status).toBe(200);
    const bad = await handle(new Request('http://app.test/tskit/api/reports', { method: 'POST', body: '{"a":', headers: { 'content-type': 'application/json', 'x-user': 'u_web' } }));
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'Invalid JSON' }]);
  });

  it('answers with a malformed Host header, and leaves other routes working', async () => {
    for (const [path, status] of [
      ['/tskit/api/config', 200],
      ['/tskit/ui/elements.js', 200],
      ['/echo', 200],
    ] as const) {
      const res = await rawRequest(web.url, path, { method: path === '/echo' ? 'POST' : 'GET', headers: { host: 'bad host[' }, body: path === '/echo' ? 'hi' : undefined });
      expect(res.status, path).toBe(status);
    }
  });

  it('matches only paths URL normalization leaves unchanged', async () => {
    for (const path of ['/x/../tskit/api/me', '/tskit/x/../api/me', '/tskit/%2e%2e/tskit/api/me', '/tskit\\api/me']) {
      const res = await rawRequest(web.url, path, { headers: { 'x-user': 'u_norm' } });
      expect(res.status, path).toBe(404);
    }
  });

  it('answers methods a Request cannot carry with a JSON 405', async () => {
    for (const [path, allow] of [
      ['/tskit/webhook', 'POST'],
      ['/tskit/api/me', 'GET, HEAD, POST'],
      ['/tskit/ui/elements.js', 'GET, HEAD'],
    ]) {
      const res = await rawRequest(web.url, path!, { method: 'TRACE' });
      expect([res.status, res.headers.allow, JSON.parse(res.body)], path).toEqual([405, allow, { error: 'Method not allowed' }]);
    }
  });

  it("answers tskit's JSON 500 when tskit fails to start, and still serves the bundle", async () => {
    const h3 = createApp();
    h3.use(tskitHandler(() => Promise.reject(new Error('no database')), { getUser: () => null }));
    const s = await listen(h3);
    try {
      for (const res of [await fetch(`${s.url}/tskit/api/config`), await fetch(`${s.url}/tskit/webhook`, { method: 'POST', body: '{}' })]) {
        expect([res.status, await res.json()]).toEqual([500, { error: 'Something went wrong' }]);
      }
      expect((await fetch(`${s.url}/tskit/ui/elements.js`)).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it("reads node-mock-http's request body (Nitro 2's non-Node presets and in-process $fetch)", async () => {
    const h3 = createApp();
    h3.use(tskitHandler(app.ts, { getUser }));
    const listener = toNodeListener(h3);
    const call = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await callNodeRequestHandler(listener as never, { url: path, method: 'POST', headers, body: body as never });
      // h3 hands a mock response its body as is (here a stream), for the runtime to send.
      const text = await new Response(res.body as ConstructorParameters<typeof Response>[0]).text();
      return { status: res.status, body: text ? JSON.parse(text) : undefined };
    };
    const webhook = (reason: string) => actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason });
    for (const [label, wrap] of [
      ['an ArrayBuffer', (b: string) => new TextEncoder().encode(b).buffer],
      ['a ReadableStream', (b: string) => new Blob([b]).stream()],
      ['a Uint8Array', (b: string) => new TextEncoder().encode(b)],
      ['a string', (b: string) => b],
    ] as const) {
      const body = webhook(`mock ${label}`);
      const res = await call('/tskit/webhook', wrap(body), { 'coop-signature': signBody(body) });
      expect(res, label).toMatchObject({ status: 200, body: { ok: true, outcome: 'applied warn' } });
      const read = await call('/tskit/api/me/notifications/read', wrap('{}'), { 'content-type': 'application/json', 'x-user': 'u_mock' });
      expect(read.status, label).toBe(200);
    }
    // No body: the API's 415 and an empty webhook's signature failure, not "already read".
    expect(await call('/tskit/api/me/notifications/read', null, { 'x-user': 'u_mock' })).toEqual({ status: 415, body: { error: 'Send JSON: Content-Type application/json' } });
    expect((await call('/tskit/api/me/notifications/read', null, { 'content-type': 'application/json', 'x-user': 'u_mock' })).status).toBe(200);
    expect((await call('/tskit/webhook', undefined)).status).toBe(401);
  });

  it('500s for a mock request body stream an earlier handler read, and reuses one given as bytes', async () => {
    const h3 = createApp();
    h3.use(defineEventHandler(async (e) => void (await readRawBody(e))));
    h3.use(tskitHandler(app.ts, { getUser: () => null }));
    const listener = toNodeListener(h3);
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'mock read first' });
    const send = async (b: unknown) => {
      const res = await callNodeRequestHandler(listener as never, { url: '/tskit/webhook', method: 'POST', headers: { 'coop-signature': signBody(body) }, body: b as never });
      return { status: res.status, body: JSON.parse(await new Response(res.body as ConstructorParameters<typeof Response>[0]).text()) };
    };
    expect(await send(new Blob([body]).stream())).toEqual({
      status: 500,
      body: { error: 'request body already read: put tskitHandler before anything that reads the request body' },
    });
    expect(await send(new TextEncoder().encode(body))).toMatchObject({ status: 200, body: { ok: true } });
  });

  it('does not take a body a parser decoded to a string as the bytes sent', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'decoded' });
    const h3 = createApp();
    h3.use(
      defineEventHandler(async (e) => {
        const req = e.node.req as typeof e.node.req & { rawBody?: string };
        req.rawBody = (await readRawBody(e, 'latin1'))!;
        delete (req as unknown as Record<symbol, unknown>)[Symbol.for('h3RawBody')];
      }),
    );
    h3.use(tskitHandler(app.ts, { getUser: () => null }));
    const s = await listen(h3);
    try {
      const res = await fetch(`${s.url}/tskit/webhook`, { method: 'POST', body, headers: { 'coop-signature': signBody(body) } });
      expect([res.status, await res.json()]).toEqual([500, { error: 'request body already read: put tskitHandler before anything that reads the request body' }]);
    } finally {
      await s.close();
    }
  });

  it('takes basePath as the full path when its app is mounted under a prefix', async () => {
    const inner = createApp();
    inner.use(tskitHandler(app.ts, { getUser: () => ({ id: 'u_prefix' }), basePath: '/pre/tskit' }));
    const h3 = createApp();
    h3.use('/pre', inner.handler);
    const s = await listen(h3);
    try {
      expect((await fetch(`${s.url}/pre/tskit/api/me`)).status).toBe(200);
      expect((await fetch(`${s.url}/pre/tskit/ui/elements.js`)).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it('answers 500 JSON when getUser throws', async () => {
    const h3 = createApp();
    h3.use(
      tskitHandler(app.ts, {
        getUser: () => {
          throw new Error('session store down');
        },
      }),
    );
    const s = await listen(h3);
    try {
      const res = await fetch(`${s.url}/tskit/api/me`);
      expect([res.status, await res.json()]).toEqual([500, { error: 'Something went wrong' }]);
    } finally {
      await s.close();
    }
  });
});

describe('tskitHandler basePath', () => {
  it('normalizes basePath as createFetchHandler does', async () => {
    for (const [basePath, mounted] of [
      ['mod', '/mod'],
      ['//mod//', '/mod'],
      ['/', ''],
      ['/my app/ü', '/my%20app/%C3%BC'],
    ]) {
      const h3 = createApp();
      h3.use(tskitHandler(app.ts, { getUser: () => ({ id: 'u_base' }), basePath }));
      const s = await listen(h3);
      try {
        const get = async (path: string) => (await fetch(`${s.url}${path}`)).status;
        expect(await get(`${mounted}/api/me`), basePath).toBe(200);
        expect(await get(`${mounted}/api/me/`), basePath).toBe(200);
        expect(await get(`${mounted}/ui/elements.js`), basePath).toBe(200);
        if (mounted) expect(await get('/tskit/api/me'), basePath).toBe(404);
      } finally {
        await s.close();
      }
    }
  });

  it('works as a catch-all route, as a Nitro route file `server/routes/mod/[...path].ts`', async () => {
    const h3 = createApp();
    const router = createRouter();
    router.use('/mod/**', tskitHandler(app.ts, { getUser: () => ({ id: 'u_base' }), basePath: '/mod' }));
    h3.use(router);
    const s = await listen(h3);
    try {
      const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'route' });
      const res = await fetch(`${s.url}/mod/webhook`, { method: 'POST', body, headers: { 'coop-signature': signBody(body) } });
      expect(await res.json()).toMatchObject({ ok: true, outcome: 'applied warn' });
      expect((await fetch(`${s.url}/mod/api/me`)).status).toBe(200);
      expect((await fetch(`${s.url}/mod/ui/elements.js`)).status).toBe(200);
      expect((await fetch(`${s.url}/mod/other`)).status).toBe(404);
    } finally {
      await s.close();
    }
  });

  it('throws at creation for a basePath no request path can match', () => {
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a\\b']) {
      expect(() => tskitHandler(app.ts, { getUser: () => null, basePath }), basePath).toThrow(/basePath/);
    }
  });
});

describe('requireActive', () => {
  async function serve(opts: Partial<Parameters<typeof requireActive>[1]> = {}) {
    const h3 = createApp();
    h3.use(requireActive(app.ts, { getUser, ...opts }));
    h3.use(defineEventHandler(() => ({ ok: true })));
    return listen(h3);
  }

  beforeAll(async () => {
    app.db.users.set('u_susp', { username: 'suspended' });
    const body = actionBody({ effect: 'suspend', item: { id: 'u_susp', typeId: 'T_user' }, moderator: true });
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } })).status).toBe(200);
  });

  it('403s suspended users and passes active and signed-out ones', async () => {
    expect((await call('/posts', { user: 'u_susp', body: {} })).status).toBe(403);
    expect(await (await call('/posts', { user: 'u_rep', body: {} })).json()).toEqual({ ok: true });
    expect((await call('/posts', { body: {} })).status).toBe(200);
    // The suspended user can still appeal through the API.
    expect(await (await call('/tskit/api/me', { user: 'u_susp' })).json()).toMatchObject({ active: false });
  });

  it('as middleware: lets suspended users through `except`, matching the path h3 routes on', async () => {
    const s = await serve({ except: ['/account', /^\/appeal\/\d+$/] });
    try {
      const status = async (path: string, user: string) => (await rawRequest(s.url, path, { method: 'POST', headers: { 'x-user': user } })).status;
      expect(await status('/feed', 'u_susp')).toBe(403);
      expect(await status('/feed', 'u_rep')).toBe(200);
      expect(await status('/account/settings', 'u_susp')).toBe(200);
      expect(await status('/appeal/12', 'u_susp')).toBe(200);
      expect(await status('/appeal/x', 'u_susp')).toBe(403);
      // h3 and Nitro route these as sent, to whatever matches `/posts/…`, not `/account`.
      expect(await status('/posts/../account', 'u_susp')).toBe(403);
      expect(await status('/posts/%2e%2e/account', 'u_susp')).toBe(403);
      expect(await status('/posts/%2E%2E/account?x=/account', 'u_susp')).toBe(403);
    } finally {
      await s.close();
    }
  });

  it("stops the request with onBlocked's error in every documented use", async () => {
    let sideEffects = 0;
    const onBlocked = () => createError({ statusCode: 451, statusMessage: 'Blocked here' });
    const h3 = createApp();
    const router = createRouter();
    const activeOnly = requireActive(app.ts, { getUser, onBlocked });
    router.post(
      '/awaited',
      defineEventHandler(async (event) => {
        await activeOnly(event);
        sideEffects++;
        return { ok: true };
      }),
    );
    router.post(
      '/on-request',
      defineEventHandler({
        onRequest: [activeOnly],
        handler: () => {
          sideEffects++;
          return { ok: true };
        },
      }),
    );
    const mw = createApp();
    mw.use(requireActive(app.ts, { getUser, onBlocked }));
    mw.use(
      defineEventHandler(() => {
        sideEffects++;
        return { ok: true };
      }),
    );
    h3.use('/mw', mw.handler);
    h3.use(router);
    const s = await listen(h3);
    try {
      for (const path of ['/awaited', '/on-request', '/mw/x']) {
        const res = await fetch(`${s.url}${path}`, { method: 'POST', headers: { 'x-user': 'u_susp' } });
        expect([res.status, ((await res.json()) as { statusMessage: string }).statusMessage], path).toEqual([451, 'Blocked here']);
        expect((await fetch(`${s.url}${path}`, { method: 'POST', headers: { 'x-user': 'u_rep' } })).status, path).toBe(200);
      }
      expect(sideEffects).toBe(3);
    } finally {
      await s.close();
    }
    const plain = await serve();
    try {
      const res = await fetch(`${plain.url}/feed`, { headers: { 'x-user': 'u_susp' } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ statusCode: 403, statusMessage: 'Your account is suspended.' });
    } finally {
      await plain.close();
    }
  });

  it('redirects with onBlocked, as documented', async () => {
    const h3 = createApp();
    h3.use(
      requireActive(app.ts, {
        getUser,
        except: ['/account'],
        onBlocked: (event) => (setResponseHeader(event, 'location', '/account'), createError({ statusCode: 303 })),
      }),
    );
    h3.use(defineEventHandler(() => ({ ok: true })));
    const s = await listen(h3);
    try {
      const res = await fetch(`${s.url}/posts`, { method: 'POST', redirect: 'manual', headers: { 'x-user': 'u_susp' } });
      expect([res.status, res.headers.get('location')]).toEqual([303, '/account']);
      expect((await fetch(`${s.url}/posts`, { method: 'POST', headers: { 'x-user': 'u_susp' } })).url).toBe(`${s.url}/account`);
    } finally {
      await s.close();
    }
  });
});
