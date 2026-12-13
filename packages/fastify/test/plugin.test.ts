import { Agent, request as httpRequest } from 'node:http';
import { connect as http2Connect } from 'node:http2';
import { Transform } from 'node:stream';

import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { requireActive, tskitPlugin } from '@tskit/fastify';

import { actionBody, deliver, makeApp, signBody } from '../../core/test/harness.js';

const app = await makeApp();
let web: FastifyInstance;
let base = '';

const getUser = (request: FastifyRequest) => {
  const id = request.headers['x-user'];
  return typeof id === 'string' ? { id } : null;
};

/** A listening Fastify server with `setup` applied; `url` is its origin. */
async function serve(setup: (server: FastifyInstance) => unknown, options: FastifyServerOptions = {}) {
  const server = Fastify(options);
  await setup(server);
  const url = await server.listen({ port: 0, host: '127.0.0.1' });
  return { server, url };
}

beforeAll(async () => {
  ({ server: web, url: base } = await serve(async (server) => {
    await server.register(tskitPlugin, { ts: app.ts, getUser });
    server.post('/posts', { preHandler: requireActive(app.ts, { getUser }) }, async (_request, reply) => reply.code(201).send({ ok: true }));
    server.post('/echo', async (request) => ({ body: request.body }));
  }));
});
afterAll(async () => {
  await web.close();
  await app.ts.close();
});

/** GET `path` exactly as written (fetch() normalizes dot segments). */
const rawGet = (origin: string, path: string, headers: Record<string, string>) =>
  new Promise<{ status: number; location: string | undefined }>((resolve, reject) => {
    const { hostname, port } = new URL(origin);
    httpRequest({ hostname, port, path, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode!, location: res.headers.location });
    })
      .on('error', reject)
      .end();
  });

const call = (path: string, init: { method?: string; user?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) =>
  fetch(`${base}${path}`, {
    method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(init.user ? { 'x-user': init.user } : {}), ...init.headers },
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });

describe('tskitPlugin', () => {
  it('verifies webhooks against the raw body, whatever its content type', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'raw body' });
    expect((await call('/tskit/webhook', { raw: body })).status).toBe(401);
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(`${body}\n`) } })).status).toBe(401);
    const ok = await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, outcome: 'applied warn' });
    // Signed bytes that aren't byte-for-byte what JSON.stringify would give back.
    const spaced = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'spaced' }).replace(/,"/g, ', "');
    for (const type of ['text/plain', 'application/octet-stream', 'text/plain; x', 'application/json; charset=', ';;', '']) {
      const headers: Record<string, string> = { 'coop-signature': signBody(spaced), ...(type ? { 'content-type': type } : {}) };
      const res = await fetch(`${base}/tskit/webhook`, { method: 'POST', body: new TextEncoder().encode(spaced), headers });
      expect(res.status, type).toBe(200);
    }
    const slash = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'trailing slash' });
    expect(await (await call('/tskit/webhook/', { raw: slash, headers: { 'coop-signature': signBody(slash) } })).json()).toMatchObject({ ok: true, outcome: 'applied warn' });
  });

  it('passes the Coop-Delivery-Id header through for dedupe', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'c_1', typeId: 'T_comment' }, moderator: true, reason: 'delivery id' });
    const send = () => call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body), 'coop-delivery-id': 'abc-123' } });
    expect(await (await send()).json()).toMatchObject({ ok: true, outcome: 'applied warn', eventId: 'abc-123' });
    expect(await (await send()).json()).toMatchObject({ ok: true, duplicate: true, eventId: 'abc-123' });
  });

  it('requires a user for /me routes and serves config publicly', async () => {
    expect((await call('/tskit/api/me')).status).toBe(401);
    expect((await call('/tskit/api/me', { user: 'u_me' })).status).toBe(200);
    expect((await call('/tskit/api/me/', { user: 'u_me' })).status).toBe(200);
    expect(await (await call('/tskit/api/config')).json()).toEqual({
      policies: [
        { key: 'spam', label: 'Spam' },
        { key: 'harassment', label: 'Bullying or harassment' },
      ],
    });
    expect((await call('/tskit/api/nope', { user: 'u_me' })).status).toBe(404);
  });

  it('reports, lists, and passes refs in the path undecoded', async () => {
    const created = await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'post:p_1', policy: 'spam', details: 'ads' } });
    expect(created.status).toBe(201);
    expect((await created.json()).report).toMatchObject({ target: 'post:p_1', statusLabel: 'Under review' });
    expect((await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'post:p_1', policy: 'spam' } })).status).toBe(409);
    expect((await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'nope:1', policy: 'spam' } })).status).toBe(400);
    const mine = await (await call('/tskit/api/me/reports', { user: 'u_rep' })).json();
    expect(mine.reports).toHaveLength(1);
    expect(await (await call('/tskit/api/status/user%3Au_rep', { user: 'u_rep' })).json()).toMatchObject({ state: 'active', owner: true });
  });

  it('passes the query through', async () => {
    const user = app.ts.ref(app.ts.userEntity, 'u_query');
    for (const message of ['a', 'b', 'c']) await app.ts.notify(user, { kind: 'test', message });
    const count = async (query: string) => ((await (await call(`/tskit/api/me/notifications${query}`, { user: 'u_query' })).json()) as { notifications: unknown[] }).notifications.length;
    expect(await count('')).toBe(3);
    expect(await count('?limit=2')).toBe(2);
  });

  it('415 for a request not typed JSON, its body unread: a cross-site request cannot mark notifications read', async () => {
    const user = app.ts.ref(app.ts.userEntity, 'u_csrf');
    await app.ts.notify(user, { kind: 'test', message: 'hello' });
    const unread = async () => (await (await call('/tskit/api/me/notifications', { user: 'u_csrf' })).json()).unread;
    expect(await unread()).toBe(1);
    const markRead = (init: RequestInit) => fetch(`${base}/tskit/api/me/notifications/read`, { method: 'POST', ...init, headers: { 'x-user': 'u_csrf', ...init.headers } });
    for (const init of [
      { body: 'x', headers: { 'content-type': 'text/plain' } },
      { body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } },
      { body: '{}', headers: { 'content-type': 'application/ld+json' } },
      { body: new Blob(['{}']) },
      {},
      { method: 'PUT' },
      { method: 'DELETE' },
      { body: '{}', headers: { 'content-type': 'text/plain;charset=UTF-8' } },
      { body: new URLSearchParams({ a: '1' }) },
      // Past the API's body limit, but refused before anything reads it.
      { body: 'x'.repeat(256 * 1024), headers: { 'content-type': 'text/plain' } },
    ]) {
      const res = await markRead(init);
      expect(res.status, JSON.stringify(init).slice(0, 100)).toBe(415);
      expect(await res.json()).toEqual({ error: 'Send JSON: Content-Type application/json' });
    }
    expect(await unread()).toBe(1);
    expect((await markRead({ body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect(await unread()).toBe(0);
    expect((await markRead({ headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect((await call('/tskit/api/me', { user: 'u_csrf', headers: { 'content-type': 'text/plain' } })).status).toBe(200);
  });

  it('takes and refuses the charsets createFetchHandler does', async () => {
    const send = (type: string, body: Uint8Array | string) => fetch(`${base}/tskit/api/me/notifications/read`, { method: 'POST', body, headers: { 'content-type': type, 'x-user': 'u_charset' } });
    const utf16 = (bigEndian: boolean) => {
      const view = new DataView(new ArrayBuffer(4));
      for (const [i, c] of [...'{}'].entries()) view.setUint16(i * 2, c.charCodeAt(0), !bigEndian);
      return new Uint8Array(view.buffer);
    };
    for (const [type, body] of [
      ['application/json; charset=utf-8', '{}'],
      ['application/json; charset=utf-16le', utf16(false)],
      ['application/json; charset=utf-16be', utf16(true)],
      ['application/json; charset=utf-16', new Uint8Array([0xfe, 0xff, ...utf16(true)])],
      ['application/json; charset=""', '{}'],
      ['application/json; charset=', '{}'],
      ['application/json; foo', '{}'],
      ['APPLICATION/JSON', '{}'],
    ] as const) {
      expect((await send(type, body)).status, type).toBe(200);
    }
    for (const [type, charset] of [
      ['application/json; charset=iso-8859-1', 'ISO-8859-1'],
      ['application/json; charset=utf8', 'UTF8'],
      ['application/json; charset=utf-7', 'UTF-7'],
      ['application/json; charset=utf-32', 'UTF-32'],
    ]) {
      const res = await send(type!, '{}');
      expect(res.status, type).toBe(415);
      expect(await res.json()).toEqual({ error: `unsupported charset "${charset}"` });
    }
    for (const type of ['application/json, text/plain', 'text/plain; x']) {
      const res = await send(type, '{}');
      expect([res.status, await res.json()], type).toEqual([415, { error: 'Send JSON: Content-Type application/json' }]);
    }
  });

  it('answers body errors as JSON with their status', async () => {
    const send = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-user': 'u_errors', ...headers }, duplex: 'half' } as RequestInit);
    for (const [label, res, status, error] of [
      ['invalid JSON', await send('/tskit/api/reports', '{"a":'), 400, 'Invalid JSON'],
      ['invalid UTF-8', await send('/tskit/api/reports', new Uint8Array([0x7b, 0xff, 0x7d])), 400, 'Invalid JSON'],
      ['a top-level primitive', await send('/tskit/api/reports', '"x"'), 400, 'JSON body must be an object or array'],
      ['past 64 kB', await send('/tskit/api/reports', JSON.stringify({ details: 'x'.repeat(64 * 1024) })), 413, 'Payload too large'],
      ['a chunked body past 64 kB', await send('/tskit/api/reports', new Blob(['{"d":"', 'x'.repeat(64 * 1024), '"}']).stream() as unknown as BodyInit), 413, 'Payload too large'],
      ['a webhook past 1 MB', await send('/tskit/webhook', new Uint8Array(1024 * 1024 + 1)), 413, 'Payload too large'],
    ] as const) {
      expect(res.status, label).toBe(status);
      expect(res.headers.get('content-type'), label).toMatch(/^application\/json/);
      expect(await res.json(), label).toEqual({ error });
    }
  });

  it("answers its own errors as JSON 500s, and leaves the rest of the app's body parsing alone", async () => {
    const failing = await serve(async (server) => {
      await server.register(tskitPlugin, {
        ts: app.ts,
        getUser: () => {
          throw Object.assign(new Error('secret session detail'), { statusCode: 401 });
        },
      });
      server.post('/form', async (request) => ({ body: request.body }));
    }, { logger: false });
    try {
      const res = await fetch(`${failing.url}/tskit/api/me`);
      expect([res.status, await res.json()]).toEqual([500, { error: 'Something went wrong' }]);
      // The app's own routes keep Fastify's JSON parser, its 415 and its error format.
      expect(await (await fetch(`${failing.url}/form`, { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } })).json()).toEqual({ body: { a: 1 } });
      const text = await fetch(`${failing.url}/form`, { method: 'POST', body: 'x', headers: { 'content-type': 'text/csv' } });
      expect(text.status).toBe(415);
      expect(await text.json()).toMatchObject({ code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' });
    } finally {
      await failing.server.close();
    }
  });

  it('matches paths case-sensitively and undecoded, as createFetchHandler does', async () => {
    for (const path of ['/TSKIT/api/me', '/tskit/API/me', '/tskit/api/ME', '/tskit/UI/elements.js', '/tskit%2Fapi/me', '/%74skit/api/me', '/tskit/ui%2Felements.js']) {
      const res = await call(path, { user: 'u_case' });
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type') ?? '', path).not.toMatch(/javascript/);
    }
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'case' });
    expect((await call('/tskit/Webhook', { raw: body, headers: { 'coop-signature': signBody(body) } })).status).toBe(404);
    // Even in an app whose router ignores case and trailing slashes.
    const loose = await serve((server) => server.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_case' }) }), { routerOptions: { caseSensitive: false, ignoreTrailingSlash: true } });
    try {
      expect((await fetch(`${loose.url}/tskit/api/me`)).status).toBe(200);
      expect((await fetch(`${loose.url}/tskit/api/me/`)).status).toBe(200);
      expect((await fetch(`${loose.url}/TSKIT/api/me`)).status).toBe(404);
      expect((await fetch(`${loose.url}/tskit/webhook/`, { method: 'POST', body, headers: { 'coop-signature': signBody(body) } })).status).toBe(200);
    } finally {
      await loose.server.close();
    }
  });

  it('serves the elements bundle, with HEAD and ETag revalidation', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toContain('customElements.define');
    const etag = res.headers.get('etag')!;
    expect((await call('/tskit/ui/elements.js', { headers: { 'if-none-match': etag } })).status).toBe(304);
    const head = await call('/tskit/ui/elements.js', { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([200, res.headers.get('content-length'), '']);
    expect(Number(head.headers.get('content-length'))).toBeGreaterThan(0);
    expect((await call('/tskit/ui/nope.js')).status).toBe(404);
    for (const path of ['/tskit/ui/../package.json', '/tskit/ui/%2e%2e/package.json', '/tskit/ui/..%2Fpackage.json']) {
      expect((await rawGet(base, path, {})).status, path).toBe(404);
    }
    const noHead = await serve((server) => server.register(tskitPlugin, { ts: app.ts, getUser }), { exposeHeadRoutes: false });
    try {
      expect((await fetch(`${noHead.url}/tskit/ui/elements.js`, { method: 'HEAD' })).status).toBe(200);
    } finally {
      await noHead.server.close();
    }
  });
});

describe('tskitPlugin connections and hooks', () => {
  /** Sends a chunked body of `size` bytes on `agent`; resolves to the response's status and headers. */
  const sendChunked = (origin: string, agent: Agent, path: string, size: number, headers: Record<string, string>) =>
    new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
      const { hostname, port } = new URL(origin);
      let answered = false;
      const req = httpRequest({ hostname, port, path, method: 'POST', agent, headers }, (res) => {
        answered = true;
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode!, connection: res.headers.connection }));
      });
      // The server may close the connection before the whole body is written.
      req.on('error', (e) => (answered ? undefined : reject(e)));
      const chunk = Buffer.alloc(16 * 1024, 0x61);
      for (let sent = 0; sent < size; sent += chunk.length) req.write(chunk);
      req.end();
    });
  const getOn = (origin: string, agent: Agent, path: string) =>
    new Promise<number>((resolve, reject) => {
      const { hostname, port } = new URL(origin);
      httpRequest({ hostname, port, path, agent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      })
        .on('error', reject)
        .end();
    });
  const within = <T,>(promise: Promise<T>, ms = 10_000) =>
    Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms))]);

  it('closes the connection after a body it stopped reading, so the next request is answered and the server closes', async () => {
    const { server, url } = await serve((s) => s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_chunked' }) }));
    try {
      for (const [path, size, headers] of [
        ['/tskit/api/me/notifications/read', 4 * 1024 * 1024, { 'content-type': 'application/json' }],
        ['/tskit/webhook', 5 * 1024 * 1024, {}],
      ] as const) {
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });
        try {
          const res = await within(sendChunked(url, agent, path, size, headers));
          expect(res, path).toEqual({ status: 413, connection: 'close' });
          expect(await within(getOn(url, agent, '/tskit/api/config')), path).toBe(200);
        } finally {
          agent.destroy();
        }
      }
      // A body read to its end keeps the connection.
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      try {
        const res = await within(sendChunked(url, agent, '/tskit/api/me/notifications/read', 1, { 'content-type': 'application/json' }));
        expect(res.connection).not.toBe('close');
      } finally {
        agent.destroy();
      }
    } finally {
      await within(server.close());
    }
  }, 60_000);

  it("lets the app's hooks see the request's Content-Type", async () => {
    const seen: string[] = [];
    const record = (hook: string) => async (request: FastifyRequest) => {
      if (request.url.startsWith('/tskit/')) seen.push(`${hook} ${request.headers['content-type']}`);
    };
    const { server, url } = await serve(async (s) => {
      for (const hook of ['onRequest', 'preParsing', 'preValidation', 'preHandler'] as const) s.addHook(hook, record(`${hook} before`));
      await s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_hooks' }) });
      for (const hook of ['onRequest', 'preParsing', 'preValidation', 'preHandler'] as const) s.addHook(hook, record(`${hook} after`));
    });
    try {
      for (const [type, body, status] of [
        ['text/plain; x', 'x', 415],
        ['application/json; foo', '{}', 200],
        ['application/json', undefined, 200],
      ] as const) {
        seen.length = 0;
        const res = await fetch(`${url}/tskit/api/me/notifications/read`, { method: 'POST', body, headers: { 'content-type': type } });
        expect(res.status, type).toBe(status);
        expect(seen, type).toEqual(['onRequest', 'preParsing', 'preValidation', 'preHandler'].flatMap((hook) => [`${hook} before ${type}`, `${hook} after ${type}`]));
      }
    } finally {
      await server.close();
    }
  });

  it("answers errors from the app's hooks as { error } JSON: 4xx with their message, 5xx without, anything else a 500", async () => {
    const { server, url } = await serve(async (s) => {
      s.addHook('onRequest', async (request) => {
        if (request.headers['x-limit']) throw Object.assign(new Error('Slow down'), { statusCode: 429 });
        // http-errors style: `status` without `statusCode`.
        if (request.headers['x-teapot']) throw Object.assign(new Error("I'm a teapot"), { status: 418 });
        if (request.headers['x-down']) throw Object.assign(new Error('replica lag 30s'), { status: 503 });
        if (request.headers['x-odd']) throw Object.assign(new Error('odd'), { status: 302 });
      });
      s.addHook('preHandler', async (request) => {
        if (request.headers['x-fail']) throw new Error('database password is hunter2');
      });
      await s.register(tskitPlugin, { ts: app.ts, getUser: () => null });
    }, { logger: false });
    try {
      const limited = await fetch(`${url}/tskit/api/config`, { headers: { 'x-limit': '1' } });
      expect([limited.status, await limited.json()]).toEqual([429, { error: 'Slow down' }]);
      const failed = await fetch(`${url}/tskit/api/config`, { headers: { 'x-fail': '1' } });
      expect([failed.status, await failed.json()]).toEqual([500, { error: 'Something went wrong' }]);
      const teapot = await fetch(`${url}/tskit/api/config`, { headers: { 'x-teapot': '1' } });
      expect([teapot.status, await teapot.json()]).toEqual([418, { error: "I'm a teapot" }]);
      const down = await fetch(`${url}/tskit/api/config`, { headers: { 'x-down': '1' } });
      expect([down.status, await down.json()]).toEqual([503, { error: 'Something went wrong' }]);
      const odd = await fetch(`${url}/tskit/api/config`, { headers: { 'x-odd': '1' }, redirect: 'manual' });
      expect([odd.status, await odd.json()]).toEqual([500, { error: 'Something went wrong' }]);
    } finally {
      await server.close();
    }
  });

  /** An HTTP/2 server with `setup` applied, and a client session to it. */
  async function h2Serve(setup: (server: FastifyInstance) => unknown) {
    const server = Fastify({ http2: true, logger: false }) as unknown as FastifyInstance;
    await setup(server);
    const url = await server.listen({ port: 0, host: '127.0.0.1' });
    const session = http2Connect(url);
    const sessionErrors: Error[] = [];
    session.on('error', (e) => sessionErrors.push(e));
    /**
     * Sends a request on the session and resolves once its stream has closed (failing after 10 s:
     * a stream left open never closes; the margin is for loaded machines).
     * `body` is written in 64 KiB chunks with backpressure, or all at once.
     */
    const h2 = (headers: Record<string, string>, body?: string | Buffer, write: 'chunks' | 'whole' = 'whole') =>
      within(
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const stream = session.request(headers);
          let status = 0;
          let text = '';
          stream.on('response', (h) => (status = Number(h[':status'])));
          stream.setEncoding('utf8').on('data', (d: string) => (text += d));
          // Writes after the response may fail once the server stops reading.
          stream.on('error', (e) => (status ? undefined : reject(e)));
          stream.on('close', () => resolve({ status, body: text }));
          if (body === undefined || write === 'whole') {
            stream.end(body);
            return;
          }
          const bytes = Buffer.from(body);
          let at = 0;
          const pump = () => {
            while (at < bytes.length) {
              const chunk = bytes.subarray(at, (at += 64 * 1024));
              if (!stream.write(chunk)) return void stream.once('drain', pump);
            }
            stream.end();
          };
          pump();
        }),
        10_000,
      );
    return {
      h2,
      session,
      sessionErrors,
      close: async () => {
        session.destroy();
        await server.close();
      },
    };
  }

  it('serves HTTP/2', async () => {
    const { h2, close } = await h2Serve((s) => s.register(tskitPlugin, { ts: app.ts, getUser: (request) => ({ id: String(request.headers['x-user']) }) }));
    try {
      expect(await h2({ ':path': '/tskit/api/config' })).toMatchObject({ status: 200 });
      expect((await h2({ ':path': '/tskit/api/me', 'x-user': 'u_h2' })).status).toBe(200);
      expect((await h2({ ':path': '/tskit/api/me/notifications/read', ':method': 'POST', 'content-type': 'application/json', 'x-user': 'u_h2' }, '{}')).status).toBe(200);
      expect(await h2({ ':path': '/tskit/api/reports', ':method': 'POST', 'content-type': 'application/json', 'x-user': 'u_h2' }, 'x'.repeat(80 * 1024))).toEqual({ status: 413, body: JSON.stringify({ error: 'Payload too large' }) });
      const ui = await h2({ ':path': '/tskit/ui/elements.js' });
      expect([ui.status, ui.body]).toEqual([200, expect.stringContaining('customElements.define')]);
    } finally {
      await close();
    }
  });

  it('finishes HTTP/2 streams whose body it left unread, so the session stays usable', async () => {
    const { h2, sessionErrors, close } = await h2Serve((s) => s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_h2big' }) }));
    const big = Buffer.alloc(4 * 1024 * 1024, 0x61);
    try {
      for (const path of ['/tskit/webhook', '/tskit/api/reports', '/tskit/api/me/notifications/read']) {
        for (const write of ['chunks', 'whole'] as const) {
          for (const length of [true, false]) {
            const label = `${path} ${write} ${length ? 'with' : 'without'} content-length`;
            const headers = { ':path': path, ':method': 'POST', 'content-type': 'application/json', ...(length ? { 'content-length': String(big.length) } : {}) };
            expect((await h2(headers, big, write)).status, label).toBe(413);
            expect((await h2({ ':path': '/tskit/api/config' })).status, label).toBe(200);
          }
        }
      }
      // Refused unread (415) too.
      expect((await h2({ ':path': '/tskit/api/me/notifications/read', ':method': 'POST', 'content-type': 'text/plain' }, big, 'chunks')).status).toBe(415);
      expect((await h2({ ':path': '/tskit/api/config' })).status).toBe(200);
      expect(sessionErrors).toEqual([]);
    } finally {
      await close();
    }
  }, 120_000);

  it("cancels the stream and closes the HTTP/2 session gracefully past 16 MiB discarded; the session's other streams finish", async () => {
    const { h2, session, close } = await h2Serve((s) => s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_goaway' }) }));
    try {
      // Another stream, mid-upload while the large one is discarded.
      const other = session.request({ ':path': '/tskit/api/me/notifications/read', ':method': 'POST', 'content-type': 'application/json' });
      let otherStatus = 0;
      other.on('response', (h) => (otherStatus = Number(h[':status'])));
      const otherClosed = new Promise((resolve) => other.on('close', resolve));
      other.on('error', () => {});
      other.resume();
      other.write('{');
      const closed = new Promise((resolve) => session.once('close', resolve));
      const res = await h2({ ':path': '/tskit/webhook', ':method': 'POST' }, Buffer.alloc(24 * 1024 * 1024), 'chunks').catch(() => ({ status: 0 }));
      expect([0, 413]).toContain(res.status);
      other.end('}');
      await within(otherClosed, 10_000);
      expect(otherStatus).toBe(200);
      await within(closed, 10_000);
    } finally {
      await close();
    }
  }, 30_000);

  it("ends the body of a request on a path that isn't tskit's after all (a 404), over HTTP/1.1 and HTTP/2", async () => {
    const paths = ['/tskit/%61pi/reports', '/tskit/%77ebhook'];
    const { server, url } = await serve((s) => s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_404' }) }));
    try {
      for (const path of paths) {
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });
        try {
          expect((await within(sendChunked(url, agent, path, 4 * 1024 * 1024, { 'content-type': 'application/json' }))).status, path).toBe(404);
          expect(await within(getOn(url, agent, '/tskit/api/config')), path).toBe(200);
        } finally {
          agent.destroy();
        }
      }
    } finally {
      await within(server.close());
    }
    const { h2, sessionErrors, close } = await h2Serve((s) => s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_404' }) }));
    const big = Buffer.alloc(4 * 1024 * 1024, 0x61);
    try {
      for (const path of paths) {
        for (const write of ['chunks', 'whole'] as const) {
          for (const length of [true, false]) {
            const label = `${path} ${write} ${length}`;
            const headers = { ':path': path, ':method': 'POST', 'content-type': 'application/json', ...(length ? { 'content-length': String(big.length) } : {}) };
            expect((await h2(headers, big, write)).status, label).toBe(404);
            expect((await h2({ ':path': '/tskit/api/config' })).status, label).toBe(200);
          }
        }
      }
      expect(sessionErrors).toEqual([]);
    } finally {
      await close();
    }
  }, 120_000);

  it('does not take the body of an HTTP/2 request the client aborted as complete', async () => {
    const user = app.ts.ref(app.ts.userEntity, 'u_h2abort');
    await app.ts.notify(user, { kind: 'test', message: 'hello' });
    const unread = async () => (await app.ts.me(user)).unread;
    expect(await unread()).toBe(1);
    // A complete JSON object, then the stream (or the whole session) goes away before it ends:
    // HTTP/2's compatibility API ends such a body as if complete, and emits 'aborted'.
    for (const abort of ['stream', 'session'] as const) {
      const { session, close } = await h2Serve((s) => s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_h2abort' }) }));
      try {
        const stream = session.request({ ':path': '/tskit/api/me/notifications/read', ':method': 'POST', 'content-type': 'application/json' });
        stream.on('error', () => {});
        const closed = new Promise((resolve) => stream.on('close', resolve));
        stream.write('{}');
        await new Promise((resolve) => setTimeout(resolve, 200));
        if (abort === 'stream') stream.destroy();
        else session.destroy();
        await within(closed);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(await unread(), abort).toBe(1);
      } finally {
        await close();
      }
    }
  });

  it("reads the body the app's preParsing hooks hand on, over HTTP/1.1 and HTTP/2", async () => {
    // A preParsing hook decoding a base64 body: only the decoded body is JSON.
    const setup = async (s: FastifyInstance) => {
      s.addHook('preParsing', async (request, _reply, payload) => {
        if (request.headers['x-base64'] !== '1') return payload;
        let text = '';
        return payload.pipe(
          new Transform({
            transform(chunk, _encoding, done) {
              text += chunk;
              done();
            },
            flush(done) {
              done(null, Buffer.from(text, 'base64'));
            },
          }),
        );
      });
      await s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_pre' }) });
    };
    const encoded = Buffer.from('{}').toString('base64');
    const { server, url } = await serve(setup);
    try {
      const res = await fetch(`${url}/tskit/api/me/notifications/read`, { method: 'POST', body: encoded, headers: { 'content-type': 'application/json', 'x-base64': '1' } });
      expect(res.status).toBe(200);
    } finally {
      await server.close();
    }
    const { h2, close } = await h2Serve(setup);
    try {
      for (const length of [true, false]) {
        const headers = { ':path': '/tskit/api/me/notifications/read', ':method': 'POST', 'x-base64': '1', 'content-type': 'application/json', ...(length ? { 'content-length': String(encoded.length) } : {}) };
        expect((await h2(headers, encoded)).status, String(length)).toBe(200);
        // Without the header, the same body is not JSON.
        expect((await h2({ ...headers, 'x-base64': '0' }, encoded)).status, String(length)).toBe(400);
      }
    } finally {
      await close();
    }
  });

  it("keeps the request's Content-Type for preParsing hooks an onRoute hook adds", async () => {
    const seen: (string | undefined)[] = [];
    const { server, url } = await serve(async (s) => {
      s.addHook('onRoute', (routeOptions) => {
        const hook = async (request: FastifyRequest) => {
          seen.push(request.headers['content-type']);
        };
        const existing = routeOptions.preParsing ?? [];
        routeOptions.preParsing = [...(Array.isArray(existing) ? existing : [existing]), hook];
      });
      await s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_onroute' }) });
    });
    try {
      for (const [type, status, error] of [
        ['text/plain; x', 415, { error: 'Send JSON: Content-Type application/json' }],
        ['application/json; foo', 200, null],
      ] as const) {
        seen.length = 0;
        const res = await fetch(`${url}/tskit/api/me/notifications/read`, { method: 'POST', body: '{}', headers: { 'content-type': type } });
        expect(res.status, type).toBe(status);
        if (error) expect(await res.json()).toEqual(error);
        expect(seen, type).toEqual([type]);
      }
    } finally {
      await server.close();
    }
  });
});

describe('tskitPlugin basePath', () => {
  /** A server with only tskitPlugin on `basePath`; `get(path)` resolves to the status. */
  async function mount(basePath: string, prefix?: string) {
    const { server, url } = await serve((s) => s.register(tskitPlugin, { ts: app.ts, getUser: () => ({ id: 'u_base' }), basePath, prefix }));
    return { get: async (path: string) => (await fetch(`${url}${path}`)).status, close: () => server.close() };
  }

  it('normalizes basePath as createFetchHandler does', async () => {
    for (const [basePath, mounted] of [
      ['mod', '/mod'],
      ['/mod', '/mod'],
      ['mod/', '/mod'],
      ['//mod//', '/mod'],
      ['/', ''],
      ['/my app/ü', '/my%20app/%C3%BC'],
      ['/a%25b', '/a%25b'],
      // Fastify route syntax is plain text in basePath.
      ['/a:b/(c)/d', '/a:b/(c)/d'],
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
    const m = await mount('/a:b');
    try {
      expect(await m.get('/a/api/me')).toBe(404);
      expect(await m.get('/x/api/me')).toBe(404);
    } finally {
      await m.close();
    }
  });

  it("mounts under a Fastify prefix", async () => {
    const m = await mount('/mod', '/v1');
    try {
      expect(await m.get('/v1/mod/api/me')).toBe(200);
      expect(await m.get('/v1/mod/ui/elements.js')).toBe(200);
      expect(await m.get('/mod/api/me')).toBe(404);
    } finally {
      await m.close();
    }
  });

  it('throws at registration for a basePath no request path can match, or Fastify cannot route', async () => {
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a/./b', '/%2e%2e/b', '/a\\b', '/a*b', '/a%2Ab', '/a%2Fb', '/a%2fb', '/a%3Fb', '/a%23b', '/a%3Ab', '/a%40b', '/a%2Bb', '/a%24b', '/a%26b', '/a%2Cb', '/a%3Bb', '/a%3Db', '/a%zz', '/a%E2%82']) {
      const server = Fastify();
      await expect(server.register(tskitPlugin, { ts: app.ts, getUser: () => null, basePath }).ready(), basePath).rejects.toThrow(/basePath/);
      await server.close();
    }
    const server = Fastify();
    await expect(server.register(tskitPlugin, { ts: app.ts, getUser: () => null, prefix: '/:org' }).ready()).rejects.toThrow(/prefix/);
    await server.close();
    for (const prefix of ['/v%31', '/my%20app']) {
      const other = Fastify();
      await expect(other.register(tskitPlugin, { ts: app.ts, getUser: () => null, prefix }).ready(), prefix).rejects.toThrow(/prefix/);
      await other.close();
    }
  });
});

describe('requireActive', () => {
  it('blocks suspended users; others and anonymous requests pass', async () => {
    app.db.users.set('u_sus', { username: 'suspended' });
    const body = actionBody({ effect: 'suspend', item: { id: 'u_sus', typeId: 'T_user' }, moderator: true });
    expect((await deliver(app.ts, body)).status).toBe(200);
    const blocked = await call('/posts', { user: 'u_sus', body: {} });
    expect([blocked.status, await blocked.text()]).toEqual([403, 'Your account is suspended.']);
    expect((await call('/posts', { user: 'u_ok', body: {} })).status).toBe(201);
    expect((await call('/posts', { body: {} })).status).toBe(201);
    // Suspended users can still appeal through the API.
    const { enforcements } = await (await call('/tskit/api/me/enforcements', { user: 'u_sus' })).json();
    expect((await call('/tskit/api/appeals', { user: 'u_sus', body: { enforcement: enforcements[0].id, reason: 'sorry' } })).status).toBe(201);
  });

  it('skips `except` paths and answers with onBlocked', async () => {
    app.db.users.set('u_sus2', { username: 'suspended2' });
    await deliver(app.ts, actionBody({ effect: 'suspend', item: { id: 'u_sus2', typeId: 'T_user' }, moderator: true }));
    const { server, url } = await serve((s) => {
      s.addHook('preHandler', requireActive(app.ts, { getUser, except: ['/account', /^\/appeal\//], onBlocked: (_request, reply) => reply.redirect('/account') }));
      for (const path of ['/account', '/account/settings', '/appeal/1', '/feed', '/posts/*']) s.get(path, async () => 'ok');
    });
    try {
      const get = (path: string) => fetch(`${url}${path}`, { headers: { 'x-user': 'u_sus2' }, redirect: 'manual' });
      for (const path of ['/account', '/account/settings?x=1', '/appeal/1']) expect((await get(path)).status, path).toBe(200);
      const feed = await get('/feed');
      expect([feed.status, feed.headers.get('location')]).toEqual([302, '/account']);
      // fetch() would resolve the dot segments: send the path as written. The route sees it
      // undecoded, and so does `except`.
      for (const path of ['/posts/%2e%2e/account', '/posts/%2E%2E/account/settings']) {
        const res = await rawGet(url, path, { 'x-user': 'u_sus2' });
        expect([res.status, res.location], path).toEqual([302, '/account']);
      }
    } finally {
      await server.close();
    }
  });
});
