import { Controller, Get, HttpCode, Module, type NestApplicationOptions, Post, type Type, UseGuards } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AllowSuspended, RequireActiveGuard, TskitModule } from '@tskit/nestjs';

import { actionBody, makeApp, signBody } from '../../core/test/harness.js';

const app = await makeApp();
for (const id of ['u_blocked', 'u_blocked2', 'u_async']) app.db.users.set(id, { username: id });

const getUser = (req: Request) => {
  const id = req.get('x-user');
  return id ? { id } : null;
};

@Controller('posts')
class PostsController {
  @Post()
  @HttpCode(201)
  @UseGuards(RequireActiveGuard)
  create() {
    return {};
  }
}

/** Starts `module` on a free port; `url` has no trailing slash. */
async function start(module: Type, opts: NestApplicationOptions = {}, setup?: (nest: NestExpressApplication) => void) {
  const nest = await NestFactory.create<NestExpressApplication>(module, { logger: false, ...opts });
  setup?.(nest);
  await nest.listen(0, '127.0.0.1');
  return { url: (await nest.getUrl()).replace(/\/$/, ''), close: () => nest.close() };
}

type Init = { method?: string; user?: string; body?: unknown; raw?: BodyInit; headers?: Record<string, string> };
const caller = (url: () => string) => (path: string, init: Init = {}) =>
  fetch(`${url()}${path}`, {
    method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(init.user ? { 'x-user': init.user } : {}), ...init.headers },
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });

/** A signed webhook taking `effect` on `item`. */
const webhook = (effect: string, item: { id: string; typeId: string }, headers: Record<string, string> = {}) => {
  const body = actionBody({ effect, item, moderator: true });
  return { raw: body, headers: { 'coop-signature': signBody(body), ...headers } };
};

let server: Awaited<ReturnType<typeof start>>;
const call = caller(() => server.url);

beforeAll(async () => {
  @Module({ imports: [TskitModule.forRoot({ trustSafety: app.ts, getUser })], controllers: [PostsController] })
  class AppModule {}
  server = await start(AppModule, { bodyParser: false });
});
afterAll(async () => {
  await server.close();
  await app.ts.close();
});

describe('TskitModule', () => {
  it('verifies webhooks against the raw body', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true });
    expect((await call('/tskit/webhook', { raw: body })).status).toBe(401);
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(`${body}\n`) } })).status).toBe(401);
    const ok = await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, outcome: 'applied warn' });
  });

  it('passes the Coop-Delivery-Id header through for dedupe', async () => {
    const send = () => call('/tskit/webhook', webhook('warn', { id: 'c_1', typeId: 'T_comment' }, { 'coop-delivery-id': 'nest-123' }));
    expect(await (await send()).json()).toMatchObject({ ok: true, outcome: 'applied warn', eventId: 'nest-123' });
    expect(await (await send()).json()).toMatchObject({ ok: true, duplicate: true, eventId: 'nest-123' });
  });

  it('answers the API with the session user from getUser', async () => {
    expect((await call('/tskit/api/me')).status).toBe(401);
    expect(await (await call('/tskit/api/me', { user: 'u_rep' })).json()).toMatchObject({ active: true });
    expect(await (await call('/tskit/api/config')).json()).toEqual({
      policies: [
        { key: 'spam', label: 'Spam' },
        { key: 'harassment', label: 'Bullying or harassment' },
      ],
    });
    const created = await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'comment:c_2', policy: 'spam' } });
    expect(created.status).toBe(201);
    expect((await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'nope:1', policy: 'spam' } })).status).toBe(400);
    // The path below /api stays undecoded: tskit decodes the ref itself.
    expect(await (await call('/tskit/api/status/user%3Au_rep', { user: 'u_rep' })).json()).toMatchObject({ state: 'active', owner: true });
    expect((await call('/tskit/api/me/', { user: 'u_rep' })).status).toBe(200);
    expect((await call('/tskit/api', { user: 'u_rep' })).status).toBe(404);
    expect(await (await call('/tskit/api/nope', { user: 'u_rep' })).json()).toEqual({ error: 'Not found' });
  });

  it('415 for a request not typed JSON, before reading its body', async () => {
    const user = app.ts.ref(app.ts.userEntity, 'u_csrf');
    await app.ts.notify(user, { kind: 'test', message: 'hello' });
    const unread = async () => (await (await call('/tskit/api/me/notifications', { user: 'u_csrf' })).json()).unread;
    expect(await unread()).toBe(1);
    const markRead = (init: RequestInit) =>
      fetch(`${server.url}/tskit/api/me/notifications/read`, { method: 'POST', ...init, headers: { 'x-user': 'u_csrf', ...init.headers } });
    for (const init of [
      { body: 'x', headers: { 'content-type': 'text/plain' } },
      { body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } },
      { body: new Blob(['{}']) },
      {},
      { method: 'PUT' },
      { body: '{}', headers: { 'content-type': 'application/json; charset=utf-7' } },
      // Past 64 kB, but refused before it is read.
      { body: 'x'.repeat(65 * 1024), headers: { 'content-type': 'text/plain' } },
    ]) {
      const res = await markRead(init);
      expect(res.status, JSON.stringify(init).slice(0, 80)).toBe(415);
    }
    expect(await unread()).toBe(1);
    expect((await markRead({ headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect(await unread()).toBe(0);
  });

  it("answers the body parsers' errors as JSON with their status", async () => {
    const send = (path: string, body: BodyInit, headers: Record<string, string> = {}) => call(path, { raw: body, user: 'u_errors', headers });
    for (const [label, res, status, error] of [
      ['invalid JSON', await send('/tskit/api/reports', '{"a":'), 400, 'Invalid JSON'],
      ['past 64 kB', await send('/tskit/api/reports', JSON.stringify({ details: 'x'.repeat(64 * 1024) })), 413, 'Payload too large'],
      ['an unknown content encoding', await send('/tskit/api/reports', '{}', { 'content-encoding': 'nope' }), 415, 'unsupported content encoding "nope"'],
      ['a webhook past 1 MB', await send('/tskit/webhook', new Uint8Array(1024 * 1024 + 1)), 413, 'Payload too large'],
    ] as const) {
      expect(res.status, label).toBe(status);
      expect(res.headers.get('content-type'), label).toMatch(/^application\/json/);
      expect(await res.json(), label).toEqual({ error });
    }
  });

  it('matches paths case-sensitively', async () => {
    for (const path of ['/TSKIT/api/me', '/tskit/API/me', '/tskit/UI/elements.js']) {
      const res = await call(path, { user: 'u_case' });
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type') ?? '', path).not.toMatch(/javascript/);
    }
    expect((await call('/tskit/Webhook', webhook('warn', { id: 'p_1', typeId: 'T_post' }))).status).toBe(404);
  });

  it('serves the elements bundle', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(await res.text()).toContain('customElements.define');
    expect((await call('/tskit/ui/elements.js', { headers: { 'if-none-match': res.headers.get('etag')! } })).status).toBe(304);
    for (const path of ['/tskit/ui/nope.js', '/tskit/ui/%2E%2E/index.js', '/tskit/ui/..%2Findex.js']) expect((await call(path)).status, path).toBe(404);
  });

  it('answers 500 JSON when getUser throws', async () => {
    @Module({ imports: [TskitModule.forRoot({ trustSafety: app.ts, getUser: () => Promise.reject(new Error('session store down')) })] })
    class Broken {}
    const s = await start(Broken, { bodyParser: false });
    try {
      const res = await fetch(`${s.url}/tskit/api/me`);
      expect([res.status, await res.json()]).toEqual([500, { error: 'Something went wrong' }]);
    } finally {
      await s.close();
    }
  });
});

describe('RequireActiveGuard', () => {
  it('blocks suspended users; anonymous requests pass', async () => {
    await call('/tskit/webhook', webhook('suspend', { id: 'u_blocked', typeId: 'T_user' }));
    const blocked = await call('/posts', { user: 'u_blocked', body: {} });
    expect([blocked.status, (await blocked.json()).message]).toEqual([403, 'Your account is suspended.']);
    expect((await call('/posts', { user: 'u_rep', body: {} })).status).toBe(201);
    expect((await call('/posts', { body: {} })).status).toBe(201);
    // They can still appeal.
    const { enforcements } = await (await call('/tskit/api/me/enforcements', { user: 'u_blocked' })).json();
    expect((await call('/tskit/api/appeals', { user: 'u_blocked', body: { enforcement: enforcements[0].id, reason: 'sorry' } })).status).toBe(201);
  });

  it('app-wide, lets @AllowSuspended() routes through', async () => {
    @Controller()
    class AccountController {
      @Get('feed')
      feed() {
        return { ok: true };
      }

      @Get('account')
      @AllowSuspended()
      account() {
        return { ok: true };
      }
    }
    @AllowSuspended()
    @Controller()
    class AppealController {
      @Get('appeal')
      appeal() {
        return { ok: true };
      }
    }
    @Module({
      imports: [TskitModule.forRoot({ trustSafety: app.ts, getUser })],
      controllers: [AccountController, AppealController],
      providers: [{ provide: APP_GUARD, useClass: RequireActiveGuard }],
    })
    class Guarded {}
    const s = await start(Guarded);
    const get = caller(() => s.url);
    try {
      await call('/tskit/webhook', webhook('suspend', { id: 'u_blocked2', typeId: 'T_user' }));
      expect((await get('/feed', { user: 'u_blocked2' })).status).toBe(403);
      expect((await get('/feed', { user: 'u_rep' })).status).toBe(200);
      expect((await get('/account', { user: 'u_blocked2' })).status).toBe(200);
      expect((await get('/appeal', { user: 'u_blocked2' })).status).toBe(200);
    } finally {
      await s.close();
    }
  });
});

describe("Nest's body parsers", () => {
  @Module({ imports: [TskitModule.forRoot({ trustSafety: app.ts, getUser })] })
  class Parsed {}

  it('with `rawBody: true`, the webhook verifies the bytes Nest kept', async () => {
    const s = await start(Parsed, { rawBody: true });
    try {
      const res = await caller(() => s.url)('/tskit/webhook', webhook('warn', { id: 'c_2', typeId: 'T_comment' }));
      expect(await res.json()).toMatchObject({ ok: true, outcome: 'applied warn' });
      expect((await caller(() => s.url)('/tskit/api/me', { user: 'u_rep' })).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it('without it, the webhook says how to keep the raw body', async () => {
    const s = await start(Parsed);
    try {
      const res = await caller(() => s.url)('/tskit/webhook', webhook('warn', { id: 'c_2', typeId: 'T_comment' }));
      expect(res.status).toBe(500);
      expect((await res.json()).error).toMatch(/bodyParser: false.*rawBody: true/);
    } finally {
      await s.close();
    }
  });
});

describe('TskitModule.forRootAsync', () => {
  it('takes the instance and getUser from a factory', async () => {
    const TS = Symbol('ts');
    @Module({ providers: [{ provide: TS, useFactory: async () => app.ts }], exports: [TS] })
    class TsModule {}
    @Module({
      imports: [
        TskitModule.forRootAsync({
          imports: [TsModule],
          inject: [TS],
          useFactory: (ts: typeof app.ts) => ({ trustSafety: ts, getUser: () => ({ id: 'u_async' }) }),
          basePath: '/mod',
        }),
      ],
      controllers: [PostsController],
    })
    class AsyncApp {}
    const s = await start(AsyncApp, { bodyParser: false });
    const get = caller(() => s.url);
    try {
      expect(await (await get('/mod/api/me/reports')).json()).toEqual({ reports: [] });
      expect((await get('/tskit/api/me')).status).toBe(404);
      expect((await get('/posts', { body: {} })).status).toBe(201);
      // The guard reads the factory's getUser too.
      await call('/tskit/webhook', webhook('suspend', { id: 'u_async', typeId: 'T_user' }));
      expect((await get('/posts', { body: {} })).status).toBe(403);
    } finally {
      await s.close();
    }
  });
});

describe('basePath', () => {
  /** A server with only TskitModule on `basePath`; `get(path)` resolves to the status. */
  async function mount(basePath: string, setup?: (nest: NestExpressApplication) => void) {
    @Module({ imports: [TskitModule.forRoot({ trustSafety: app.ts, getUser: () => ({ id: 'u_base' }), basePath })] })
    class Mounted {}
    const s = await start(Mounted, { bodyParser: false }, setup);
    return { get: async (path: string) => (await fetch(`${s.url}${path}`)).status, close: s.close };
  }

  it('normalizes basePath as createFetchHandler does', async () => {
    for (const [basePath, mounted] of [
      ['mod', '/mod'],
      ['//mod//', '/mod'],
      ['/', ''],
      ['/my app/ü', '/my%20app/%C3%BC'],
      // Express route syntax is plain text in basePath.
      ['/a:b/(c)/d*', '/a:b/(c)/d*'],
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

  it("sits below Nest's global prefix", async () => {
    const m = await mount('/tskit', (nest) => nest.setGlobalPrefix('v1'));
    try {
      expect(await m.get('/v1/tskit/api/me')).toBe(200);
      expect(await m.get('/v1/tskit/api/me/reports')).toBe(200);
      expect(await m.get('/v1/tskit/ui/elements.js')).toBe(200);
      expect(await m.get('/v1/TSKIT/api/me')).toBe(404);
      expect(await m.get('/tskit/api/me')).toBe(404);
    } finally {
      await m.close();
    }
  });

  it('throws at creation for a basePath no request path can match', () => {
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a\\b']) {
      expect(() => TskitModule.forRoot({ trustSafety: app.ts, getUser: () => null, basePath }), basePath).toThrow(/basePath/);
      expect(() => TskitModule.forRootAsync({ useFactory: () => ({ trustSafety: app.ts, getUser: () => null }), basePath }), basePath).toThrow(/basePath/);
    }
  });
});
