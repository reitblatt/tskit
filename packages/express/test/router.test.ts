import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { requireActive, tskitRouter } from '@tskit/express';

import { actionBody, deliver, makeApp, signBody } from '../../core/test/harness.js';

const app = await makeApp();
let server: Server;
let base = '';

beforeAll(async () => {
  const web = express();
  const getUser = (req: express.Request) => {
    const id = req.get('x-user');
    return id ? { id } : null;
  };
  web.use(tskitRouter(app.ts, { getUser }));
  web.use(express.json());
  web.post('/posts', requireActive(app.ts, { getUser }), (_req, res) => res.status(201).end());
  server = web.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await app.ts.close();
});

const call = (path: string, init: { method?: string; user?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) =>
  fetch(`${base}${path}`, {
    method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(init.user ? { 'x-user': init.user } : {}), ...init.headers },
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });

describe('tskitRouter', () => {
  it('verifies webhooks against the raw body', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true });
    expect((await call('/tskit/webhook', { raw: body })).status).toBe(401);
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(`${body}\n`) } })).status).toBe(401);
    const ok = await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, outcome: 'applied warn' });
  });

  it('passes the Coop-Delivery-Id header through for dedupe', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'c_1', typeId: 'T_comment' }, moderator: true, reason: 'delivery id' });
    const send = () => call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body), 'coop-delivery-id': 'abc-123' } });
    expect(await (await send()).json()).toMatchObject({ ok: true, outcome: 'applied warn', eventId: 'abc-123' });
    expect(await (await send()).json()).toMatchObject({ ok: true, duplicate: true, eventId: 'abc-123' });
  });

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
    const again = await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'post:p_1', policy: 'spam' } });
    expect(again.status).toBe(409);
    expect((await call('/tskit/api/reports', { user: 'u_author', body: { target: 'post:p_1', policy: 'spam' } })).status).toBe(400);
    expect((await call('/tskit/api/reports', { user: 'u_rep', body: { target: 'nope:1', policy: 'spam' } })).status).toBe(400);
    const mine = await (await call('/tskit/api/me/reports', { user: 'u_rep' })).json();
    expect(mine.reports).toHaveLength(1);
  });

  it('shows moderation status only to the owner, and the bare state only to viewers canView allows', async () => {
    const body = actionBody({ effect: 'remove', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'ads' });
    await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } });
    const owner = await (await call('/tskit/api/status/post:p_1', { user: 'u_author' })).json();
    expect(owner).toMatchObject({ state: 'removed', owner: true });
    expect(owner.enforcements.find((e: { effect: string }) => e.effect === 'remove')).toMatchObject({ reason: 'ads' });
    // Anonymous requests and users the app doesn't allow get the same answer as a missing item.
    expect((await call('/tskit/api/status/post:p_1')).status).toBe(401);
    const other = await call('/tskit/api/status/post:p_1', { user: 'u_rep' });
    expect([other.status, await other.json()]).toEqual([404, { error: 'Unknown item' }]);
    expect((await call('/tskit/api/status/post:nope', { user: 'u_rep' })).status).toBe(404);
    expect((await call('/tskit/api/status/user:u_author', { user: 'u_rep' })).status).toBe(404);
    expect(await (await call('/tskit/api/status/user:u_rep', { user: 'u_rep' })).json()).toMatchObject({ state: 'active', owner: true });

    const viewers = await makeApp({ overrides: { canView: ({ viewer }) => viewer.id === 'u_rep' } });
    await deliver(viewers.ts, body);
    expect(await viewers.ts.canView({ entity: 'user', id: 'u_rep' }, { entity: 'post', id: 'p_1' })).toBe('viewer');
    expect(await viewers.ts.canView({ entity: 'user', id: 'u_rep2' }, { entity: 'post', id: 'p_1' })).toBe(false);
    await viewers.ts.close();
  });

  it('clamps the notification list limit', async () => {
    for (const reason of ['a', 'b', 'c']) {
      const body = actionBody({ effect: 'warn', item: { id: 'u_rep', typeId: 'T_user' }, moderator: true, reason });
      await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } });
    }
    const count = async (limit: string) =>
      ((await (await call(`/tskit/api/me/notifications?limit=${limit}`, { user: 'u_rep' })).json()) as { notifications: unknown[] }).notifications.length;
    const all = await count('100');
    expect(all).toBeGreaterThanOrEqual(3);
    expect(await count('-1')).toBe(1);
    expect(await count('2')).toBe(2);
    expect(await count('1e9')).toBe(all);
    expect(await count('abc')).toBe(all);
  });

  it('appeals through the API; suspended users are blocked by requireActive but can still appeal', async () => {
    const body = actionBody({ effect: 'suspend', item: { id: 'u_rep2', typeId: 'T_user' }, moderator: true });
    await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body) } });
    expect((await call('/posts', { user: 'u_rep2', body: {} })).status).toBe(403);
    expect((await call('/posts', { user: 'u_rep', body: {} })).status).toBe(201);
    const me = await (await call('/tskit/api/me', { user: 'u_rep2' })).json();
    expect(me).toMatchObject({ active: false, suspension: { policies: ['Spam'] } });
    const { enforcements } = await (await call('/tskit/api/me/enforcements', { user: 'u_rep2' })).json();
    const res = await call('/tskit/api/appeals', { user: 'u_rep2', body: { enforcement: enforcements[0].id, reason: 'sorry' } });
    expect(res.status).toBe(201);
    expect((await call('/tskit/api/appeals', { user: 'u_rep', body: { enforcement: enforcements[0].id, reason: 'x' } })).status).toBe(404);
  });

  it('415 for a request not typed JSON: a cross-site request without a preflight cannot mark notifications read', async () => {
    const user = app.ts.ref(app.ts.userEntity, 'u_csrf');
    await app.ts.notify(user, { kind: 'test', message: 'hello' });
    const unread = async () => (await (await call('/tskit/api/me/notifications', { user: 'u_csrf' })).json()).unread;
    expect(await unread()).toBe(1);
    const markRead = (init: RequestInit) => fetch(`${base}/tskit/api/me/notifications/read`, { method: 'POST', ...init, headers: { 'x-user': 'u_csrf', ...init.headers } });
    for (const init of [
      { body: 'x', headers: { 'content-type': 'text/plain' } },
      { body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } },
      { body: '{}', headers: { 'content-type': 'application/ld+json' } },
      // An untyped Blob: a body without a content type.
      { body: new Blob(['{}']) },
      // No body and no content type: `fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'include' })`
      // or `navigator.sendBeacon(url)`, neither of which needs a preflight.
      {},
      { method: 'PUT' },
      { method: 'DELETE' },
      // navigator.sendBeacon(url, '{}') and with URLSearchParams.
      { body: '{}', headers: { 'content-type': 'text/plain;charset=UTF-8' } },
      { body: new URLSearchParams({ a: '1' }) },
    ]) {
      const res = await markRead(init);
      expect(res.status, JSON.stringify(init)).toBe(415);
      expect(await res.json()).toEqual({ error: 'Send JSON: Content-Type application/json' });
    }
    expect(await unread()).toBe(1);
    // What <ts-notifications mark-read> sends; JSON-typed without a body works too.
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
      ['application/json; charset=', '{}'],
      ['application/json; charset=""', '{}'],
    ] as const) {
      expect((await send(type, body)).status, type).toBe(200);
    }
    // utf-7 and utf-32 too, which express.json() would decode but createFetchHandler (TextDecoder) can't.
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
  });

  it("answers the body parsers' errors as JSON with their status", async () => {
    const send = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-user': 'u_errors', ...headers } });
    const gzip = new Uint8Array(await new Response(new Blob(['{}']).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    for (const [label, res, status, error] of [
      ['invalid JSON', await send('/tskit/api/reports', '{"a":'), 400, 'Invalid JSON'],
      ['a top-level primitive', await send('/tskit/api/reports', '"x"'), 400, 'Invalid JSON'],
      ['past 64 kB', await send('/tskit/api/reports', JSON.stringify({ details: 'x'.repeat(64 * 1024) })), 413, 'Payload too large'],
      ['an unknown content encoding', await send('/tskit/api/reports', '{}', { 'content-encoding': 'nope' }), 415, 'unsupported content encoding "nope"'],
      ['a corrupt gzip body', await send('/tskit/api/reports', gzip.slice(0, -4), { 'content-encoding': 'gzip' }), 400, 'unexpected end of file'],
      ['a webhook past 1 MB', await send('/tskit/webhook', new Uint8Array(1024 * 1024 + 1)), 413, 'Payload too large'],
    ] as const) {
      expect(res.status, label).toBe(status);
      expect(res.headers.get('content-type'), label).toMatch(/^application\/json/);
      expect(await res.json(), label).toEqual({ error });
    }
    expect((await send('/tskit/api/me/notifications/read', gzip, { 'content-encoding': 'gzip' })).status).toBe(200);
  });

  it('matches paths case-sensitively, as createFetchHandler does', async () => {
    for (const path of ['/TSKIT/api/me', '/tskit/API/me', '/tskit/api/ME', '/tskit/UI/elements.js']) {
      const res = await call(path, { user: 'u_case' });
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type') ?? '', path).not.toMatch(/javascript/);
    }
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true });
    expect((await call('/tskit/Webhook', { raw: body, headers: { 'coop-signature': signBody(body) } })).status).toBe(404);
  });

  it('serves the elements bundle', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(await res.text()).toContain("customElements.define");
  });
});

describe('tskitRouter basePath', () => {
  /** A server with only tskitRouter on `basePath`; `get(path)` resolves to the status. */
  async function mount(basePath: string) {
    const web = express();
    web.use(tskitRouter(app.ts, { getUser: () => ({ id: 'u_base' }), basePath }));
    const s = web.listen(0);
    await new Promise((r) => s.once('listening', r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    return {
      get: async (path: string) => (await fetch(`${url}${path}`)).status,
      close: () => new Promise((r) => s.close(r)),
    };
  }

  it('normalizes basePath as createFetchHandler does', async () => {
    for (const [basePath, mounted] of [
      ['mod', '/mod'],
      ['/mod', '/mod'],
      ['mod/', '/mod'],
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

  it('throws at creation for a basePath no request path can match', () => {
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a/./b', '/%2e%2e/b', '/a\\b']) {
      expect(() => tskitRouter(app.ts, { getUser: () => null, basePath }), basePath).toThrow(/basePath/);
    }
  });
});
