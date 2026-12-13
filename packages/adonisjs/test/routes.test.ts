import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { IgnitorFactory } from '@adonisjs/core/factories';
import type { HttpContext, Router } from '@adonisjs/core/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { requireActive, tskitRoutes } from '@tskit/adonisjs';

import { actionBody, makeApp, signBody } from '../../core/test/harness.js';

const app = await makeApp();
const getUser = (ctx: HttpContext) => {
  const id = ctx.request.header('x-user');
  return id ? { id } : null;
};

/**
 * A real Adonis app on a port: Adonis's core providers and config, `bodyparser` the router
 * middleware (`tskit`'s or Adonis's own), and `routes` registered on its router.
 */
async function serve(routes: (router: Router) => void, bodyparser: 'tskit' | 'adonis' = 'tskit') {
  const ignitor = new IgnitorFactory().withCoreProviders().withCoreConfig().create(new URL('./', import.meta.url));
  const adonis = ignitor.createApp('web');
  await adonis.init();
  await adonis.boot();
  const router = await adonis.container.make('router');
  const server = await adonis.container.make('server');
  server.use([]);
  router.use([bodyparser === 'tskit' ? () => import('@tskit/adonisjs/bodyparser_middleware') : () => import('@adonisjs/core/bodyparser_middleware')]);
  routes(router);
  await server.boot();
  const http: Server = createServer(server.handle.bind(server));
  http.listen(0);
  await new Promise((r) => http.once('listening', r));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    close: async () => {
      await new Promise((r) => http.close(r));
      await adonis.terminate();
    },
  };
}

let main: Awaited<ReturnType<typeof serve>>;

beforeAll(async () => {
  main = await serve((router) => {
    tskitRoutes(router, app.ts, { getUser });
    router.post('/posts', ({ request, response }) => response.status(201).json({ body: request.body() })).use(requireActive(app.ts, { getUser }));
    router.post('/rendered', () => 'unused').use(requireActive(app.ts, { getUser, onBlocked: () => '<p>suspended</p>' }));
    router.post('/redirected', () => 'unused').use(
      requireActive(app.ts, {
        getUser,
        onBlocked: ({ response }) => {
          response.redirect('/account');
        },
      }),
    );
  });
});
afterAll(async () => {
  await main.close();
  await app.ts.close();
});

const call = (path: string, init: { method?: string; user?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) =>
  fetch(`${main.url}${path}`, {
    method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(init.user ? { 'x-user': init.user } : {}), ...init.headers },
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
    redirect: 'manual',
  });

describe('tskitRoutes', () => {
  it('verifies webhooks against the raw body, which the bodyparser leaves unread', async () => {
    // Whitespace JSON.parse would drop: the signature is over these exact bytes.
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true }).replace('{', '{ \n');
    expect((await call('/tskit/webhook', { raw: body })).status).toBe(401);
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(`${body}\n`) } })).status).toBe(401);
    const ok = await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } });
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

  it('answers 405 to a webhook that is not a POST', async () => {
    const res = await call('/tskit/webhook');
    expect([res.status, res.headers.get('allow')]).toEqual([405, 'POST']);
  });

  it('requires a user for /me routes and serves config publicly', async () => {
    expect((await call('/tskit/api/me')).status).toBe(401);
    expect((await call('/tskit/api/me/', { user: 'u_rep' })).status).toBe(200);
    expect(await (await call('/tskit/api/config')).json()).toEqual({
      policies: [
        { key: 'spam', label: 'Spam' },
        { key: 'harassment', label: 'Bullying or harassment' },
      ],
    });
    expect((await call('/tskit/api')).status).toBe(404);
  });

  it('reports, lists and maps library errors to HTTP statuses', async () => {
    const created = await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'post:p_1', policy: 'spam', details: 'ads' } });
    expect(created.status).toBe(201);
    expect((await created.json()).report).toMatchObject({ target: 'post:p_1', statusLabel: 'Under review' });
    expect((await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'post:p_1', policy: 'spam' } })).status).toBe(409);
    expect((await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'nope:1', policy: 'spam' } })).status).toBe(400);
    expect((await (await call('/tskit/api/me/reports', { user: 'u_rep' })).json()).reports).toHaveLength(1);
  });

  it('decodes refs in the path itself', async () => {
    const res = await call('/tskit/api/status/user%3Au_rep', { user: 'u_rep' });
    expect([res.status, await res.json()]).toEqual([200, expect.objectContaining({ state: 'active', owner: true })]);
  });

  it('415 for a write not typed JSON: a cross-site request without a preflight cannot mark notifications read', async () => {
    await app.ts.notify(app.ts.ref(app.ts.userEntity, 'u_csrf'), { kind: 'test', message: 'hello' });
    const unread = async () => (await (await call('/tskit/api/me/notifications', { user: 'u_csrf' })).json()).unread;
    const markRead = (init: RequestInit) => fetch(`${main.url}/tskit/api/me/notifications/read`, { method: 'POST', ...init, headers: { 'x-user': 'u_csrf', ...init.headers } });
    for (const init of [
      { body: 'x', headers: { 'content-type': 'text/plain' } },
      { body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } },
      { body: new FormData() },
      { body: new Blob(['{}']) },
      {},
      { method: 'PUT' },
      { method: 'DELETE' },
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

  it('answers bad bodies and limits as JSON errors', async () => {
    const send = (path: string, body: BodyInit) => fetch(`${main.url}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-user': 'u_errors' } });
    for (const [label, res, status, error] of [
      ['invalid JSON', await send('/tskit/api/reports', '{"a":'), 400, 'Invalid JSON'],
      ['a top-level primitive', await send('/tskit/api/reports', '"x"'), 400, 'JSON body must be an object or array'],
      ['past 64 kB', await send('/tskit/api/reports', JSON.stringify({ details: 'x'.repeat(64 * 1024) })), 413, 'Payload too large'],
      ['a webhook past 1 MB', await send('/tskit/webhook', new Uint8Array(1024 * 1024 + 1)), 413, 'Payload too large'],
      [
        'a chunked webhook past 1 MB',
        await fetch(`${main.url}/tskit/webhook`, { method: 'POST', body: new Blob([new Uint8Array(1024 * 1024 + 1)]).stream(), duplex: 'half' } as RequestInit),
        413,
        'Payload too large',
      ],
    ] as const) {
      expect(res.status, label).toBe(status);
      expect(res.headers.get('content-type'), label).toMatch(/^application\/json/);
      expect(await res.json(), label).toEqual({ error });
    }
  });

  it('answers 500 as JSON when getUser throws', async () => {
    const broken = await serve((router) => {
      tskitRoutes(router, app.ts, {
        getUser: () => {
          throw new Error('session store down');
        },
      });
    });
    try {
      const res = await fetch(`${broken.url}/tskit/api/me`);
      expect([res.status, await res.json()]).toEqual([500, { error: 'Something went wrong' }]);
    } finally {
      await broken.close();
    }
  });

  it("answers 500, rather than misreading it, when Adonis's own bodyparser read the body", async () => {
    const parsed = await serve((router) => tskitRoutes(router, app.ts, { getUser }), 'adonis');
    try {
      const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true });
      const res = await fetch(`${parsed.url}/tskit/webhook`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'coop-signature': signBody(body) } });
      expect(res.status).toBe(500);
      expect((await res.json()).error).toMatch(/bodyparser/);
    } finally {
      await parsed.close();
    }
  });

  it('matches paths case-sensitively', async () => {
    for (const path of ['/TSKIT/api/me', '/tskit/API/me', '/tskit/api/ME', '/tskit/UI/elements.js']) {
      const res = await call(path, { user: 'u_case' });
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type') ?? '', path).not.toMatch(/javascript/);
    }
  });

  it('serves the elements bundle, and nothing else under ui/', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/javascript/);
    expect(await res.text()).toContain('customElements.define');
    const etag = res.headers.get('etag')!;
    expect((await call('/tskit/ui/elements.js', { headers: { 'if-none-match': etag } })).status).toBe(304);
    for (const path of ['/tskit/ui/nope.js', '/tskit/ui/..%2Fpackage.json', '/tskit/ui/%2e%2e/%2e%2e/package.json']) {
      expect((await call(path)).status, path).toBe(404);
    }
  });

  it('leaves the bodyparser on the app’s own routes', async () => {
    const res = await call('/posts', { user: 'u_parsed', body: { a: 1 } });
    expect([res.status, await res.json()]).toEqual([201, { body: { a: 1 } }]);
  });
});

describe('requireActive', () => {
  it('blocks suspended users, with onBlocked’s answer if any; anonymous and active users pass', async () => {
    const body = actionBody({ effect: 'suspend', item: { id: 'u_rep2', typeId: 'T_user' }, moderator: true });
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } })).status).toBe(200);

    const blocked = await call('/posts', { user: 'u_rep2', body: {} });
    expect([blocked.status, blocked.headers.get('content-type'), await blocked.text()]).toEqual([403, expect.stringMatching(/^text\/plain/), 'Your account is suspended.']);
    const rendered = await call('/rendered', { user: 'u_rep2', body: {} });
    expect([rendered.status, await rendered.text()]).toEqual([403, '<p>suspended</p>']);
    const redirected = await call('/redirected', { user: 'u_rep2', body: {} });
    expect([redirected.status, redirected.headers.get('location')]).toEqual([302, '/account']);

    expect((await call('/posts', { user: 'u_active', body: {} })).status).toBe(201);
    expect((await call('/posts', { body: {} })).status).toBe(201);
  });
});

describe('tskitRoutes basePath', () => {
  it('normalizes basePath as createFetchHandler does', async () => {
    for (const [basePath, mounted] of [
      ['mod', '/mod'],
      ['//mod//', '/mod'],
      ['/', ''],
      ['/my app/ü', '/my%20app/%C3%BC'],
    ]) {
      const m = await serve((router) => tskitRoutes(router, app.ts, { getUser: () => ({ id: 'u_base' }), basePath }));
      try {
        const get = async (path: string) => (await fetch(`${m.url}${path}`)).status;
        expect(await get(`${mounted}/api/me`), basePath).toBe(200);
        expect(await get(`${mounted}/ui/elements.js`), basePath).toBe(200);
        if (mounted) expect(await get('/api/me'), basePath).toBe(404);
      } finally {
        await m.close();
      }
    }
  });

  it('throws at creation for a basePath no request path can match, or that Adonis reads as a pattern', async () => {
    const m = await serve((router) => {
      for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a\\b', '/%C3', '/:id', '/a/*']) {
        expect(() => tskitRoutes(router, app.ts, { getUser: () => null, basePath }), basePath).toThrow(/basePath/);
      }
    });
    await m.close();
  });
});
