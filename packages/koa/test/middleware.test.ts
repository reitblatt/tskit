import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import Koa from 'koa';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { type KoaContext, requireActive, tskitMiddleware } from '@tskit/koa';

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

beforeAll(async () => {
  const web = new Koa();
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

const call = (path: string, init: { method?: string; user?: string; body?: unknown; raw?: BodyInit; headers?: Record<string, string> } = {}) =>
  fetch(`${base}${path}`, {
    method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(init.user ? { 'x-user': init.user } : {}), ...init.headers },
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });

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
    const res = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const { hostname, port } = new URL(base);
      const req = httpRequest({ hostname, port, path: '/tskit/api/../x', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
        let body = '';
        r.on('data', (c) => (body += c)).on('end', () => resolve({ status: r.statusCode, body }));
      });
      req.on('error', reject);
      req.end('{"a":1}');
    });
    expect(res).toEqual({ status: 404, body: 'app 404' });
    expect(reachedApp).toEqual({ path: '/tskit/api/../x', body: '{"a":1}' });
  });

  it('405 for methods Fetch refuses', async () => {
    const { hostname, port } = new URL(base);
    for (const path of ['/tskit/api/me', '/tskit/ui/elements.js']) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        httpRequest({ hostname, port, path, method: 'TRACE' }, (r) => resolve(r.resume().statusCode))
          .on('error', reject)
          .end();
      });
      expect(status, path).toBe(405);
    }
  });
});

describe('tskitMiddleware: UI bundle', () => {
  it('serves elements.js with an ETag, HEAD without the body, and 404 for other names', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    const text = await res.text();
    expect(text).toContain('customElements.define');
    const etag = res.headers.get('etag')!;
    expect((await call('/tskit/ui/elements.js', { headers: { 'if-none-match': etag } })).status).toBe(304);

    const head = await call('/tskit/ui/elements.js', { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([200, String(Buffer.byteLength(text)), '']);

    expect((await call('/tskit/ui/nope.js')).status).toBe(404);
    expect((await call('/tskit/ui/%2e%2e/package.json')).status).toBe(404);
    expect((await call('/tskit/ui/elements.js', { method: 'POST', raw: '{}' })).status).toBe(405);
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
    } finally {
      await s.close();
    }
  });
});
