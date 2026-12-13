import type { RequestEvent } from '@sveltejs/kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { requireActive, tskitHandle } from '@tskit/sveltekit';

import { actionBody, makeApp, signBody } from '../../core/test/harness.js';
import { buildFixture, type Fixture } from './fixture.js';

// test/fixture: a SvelteKit app whose `handle` is sequence(session, tskitHandle, tskitHandle with
// basePath '/mod/', a hook that sets `x-after`), the session user from `x-user`.
const ORIGIN = 'http://app.test';
const app = await makeApp();
let fixture: Fixture;

declare global {
  var tskitTest: typeof app.ts | undefined;
}

beforeAll(async () => {
  globalThis.tskitTest = app.ts;
  fixture = await buildFixture();
}, 120_000);
afterAll(async () => {
  delete globalThis.tskitTest;
  await fixture?.close();
  await app.ts.close();
});

interface Call {
  method?: string;
  user?: string;
  /** JSON-encoded unless `raw`. */
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
}
const call = (path: string, init: Call = {}) =>
  fixture.respond(
    new Request(`${ORIGIN}${path}`, {
      method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', ...(init.user ? { 'x-user': init.user } : {}), ...init.headers },
      body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
    }),
  );
const webhook = (body: string, headers: Record<string, string> = {}) => call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(body), ...headers } });
const suspend = (id: string) => webhook(actionBody({ effect: 'suspend', item: { id, typeId: 'T_user' }, moderator: true }));

describe('tskitHandle in a SvelteKit app', () => {
  it('verifies webhooks against the raw body and dedupes on Coop-Delivery-Id', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true });
    expect((await call('/tskit/webhook', { raw: body })).status).toBe(401);
    expect((await call('/tskit/webhook', { raw: body, headers: { 'coop-signature': signBody(`${body}\n`) } })).status).toBe(401);
    const first = await webhook(body, { 'coop-delivery-id': 'd-1' });
    expect([first.status, await first.json()]).toEqual([200, expect.objectContaining({ ok: true, outcome: 'applied warn', eventId: 'd-1' })]);
    expect(await (await webhook(body, { 'coop-delivery-id': 'd-1' })).json()).toMatchObject({ duplicate: true, eventId: 'd-1' });
  });

  it('serves the API as getUser(event) says: the session hook before it sets locals.user', async () => {
    expect((await call('/tskit/api/me')).status).toBe(401);
    expect(await (await call('/tskit/api/me', { user: 'u_api' })).json()).toMatchObject({ active: true });
    const created = await call('/tskit/api/reports', { user: 'u_api', body: { target: 'post:p_1', policy: 'spam' } });
    expect(created.status).toBe(201);
    expect(((await (await call('/tskit/api/me/reports', { user: 'u_api' })).json()) as { reports: unknown[] }).reports).toHaveLength(1);
  });

  it('answers tskit requests itself: later hooks and routes see only the rest, with bodies unread', async () => {
    const api = await call('/tskit/api/config');
    expect(api.status).toBe(200);
    expect(api.headers.get('x-after')).toBeNull();
    const hello = await call('/hello', { raw: 'hi' });
    expect([hello.status, await hello.text(), hello.headers.get('x-after')]).toEqual([200, 'hi', '1']);
    // Paths tskit doesn't own under its base fall through too.
    expect((await call('/tskit/other')).headers.get('x-after')).toBe('1');
  });

  it('serves the elements bundle', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await res.text()).toContain('customElements.define');
    expect((await call('/tskit/ui/nope.js')).status).toBe(404);
  });

  it('mounts at basePath, normalized: a second tskitHandle in the sequence', async () => {
    expect((await call('/mod/api/config')).status).toBe(200);
    expect((await call('/mod/ui/elements.js')).status).toBe(200);
    expect((await call('/mod/webhook', { raw: '{}' })).status).toBe(401);
  });

  it('413 past the body limits', async () => {
    expect((await call('/tskit/api/reports', { user: 'u_big', body: { details: 'x'.repeat(64 * 1024) } })).status).toBe(413);
    expect((await call('/tskit/webhook', { raw: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413);
  });

  it('500 without details when getUser throws', async () => {
    const res = await call('/tskit/api/me', { user: 'throw' });
    expect([res.status, await res.json()]).toEqual([500, { error: 'Something went wrong' }]);
  });
});

describe("SvelteKit's CSRF check, before any hook", () => {
  const formPost = (path: string, headers: Record<string, string>) => call(path, { user: 'u_csrf', raw: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } });

  it('refuses cross-site form-typed and untyped writes with 403 before tskit sees them', async () => {
    for (const headers of [{ origin: 'http://evil.test' }, {}] as Record<string, string>[]) {
      const res = await formPost('/tskit/api/me/notifications/read', headers);
      expect([res.status, await res.text()], JSON.stringify(headers)).toEqual([403, 'Cross-site POST form submissions are forbidden']);
    }
    // No content type and no Origin: a server-to-server POST without a body, too.
    expect((await call('/tskit/webhook', { method: 'POST', headers: { 'content-type': '' } })).status).toBe(403);
  });

  it("leaves same-origin forms to tskit's 415, and JSON (which needs a preflight cross-site) to tskit", async () => {
    const res = await formPost('/tskit/api/me/notifications/read', { origin: ORIGIN });
    expect([res.status, await res.json()]).toEqual([415, { error: 'Send JSON: Content-Type application/json' }]);
    // Coop's webhook: JSON, no Origin header.
    expect((await call('/tskit/webhook', { raw: '{}' })).status).toBe(401);
    expect((await call('/tskit/api/me/notifications/read', { user: 'u_csrf', body: {}, headers: { origin: 'http://evil.test' } })).status).toBe(200);
  });
});

describe('requireActive', () => {
  beforeAll(async () => {
    expect((await suspend('u_rep2')).status).toBe(200);
  });

  it('403 for a suspended user in an endpoint; active and anonymous users pass', async () => {
    expect((await call('/posts', { user: 'u_rep2', body: {} })).status).toBe(403);
    expect((await call('/posts', { user: 'u_rep', body: {} })).status).toBe(201);
    expect((await call('/posts', { body: {} })).status).toBe(201);
  });

  it('403 for a suspended user in a load function and a form action', async () => {
    expect((await call('/act', { user: 'u_rep2' })).status).toBe(403);
    const ok = await call('/act', { user: 'u_rep' });
    expect([ok.status, await ok.text()]).toEqual([200, expect.stringContaining('user u_rep form')]);
    const post = (user: string) => call('/act', { user, raw: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, accept: 'text/html' } });
    expect((await post('u_rep2')).status).toBe(403);
    const done = await post('u_rep');
    expect([done.status, await done.text()]).toEqual([200, expect.stringContaining('form u_rep')]);
  });

  it('returns the user', async () => {
    const user = { id: 'u_rep', name: 'A' };
    expect(await requireActive(app.ts, user)).toBe(user);
    expect(await requireActive(app.ts, null)).toBeNull();
    await expect(requireActive(app.ts, { id: 'u_rep2' })).rejects.toMatchObject({ status: 403, body: { message: 'Your account is suspended.' } });
  });
});

describe('tskitHandle options', () => {
  const event = (path: string) => ({ request: new Request(`${ORIGIN}${path}`), locals: {} }) as unknown as RequestEvent;
  const resolve = async () => new Response('app');

  it('takes the TrustSafety itself, or a getter called per request', async () => {
    const direct = tskitHandle(app.ts, { getUser: () => null });
    expect((await direct({ event: event('/tskit/api/config'), resolve })).status).toBe(200);
    expect(await (await direct({ event: event('/other'), resolve })).text()).toBe('app');

    const other = await makeApp();
    try {
      let current = app.ts;
      const handle = tskitHandle(() => current, { getUser: () => null });
      const send = async () => {
        const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'getter' });
        const request = new Request(`${ORIGIN}/tskit/webhook`, { method: 'POST', body, headers: { 'coop-signature': signBody(body), 'coop-delivery-id': 'getter-1' } });
        return (await handle({ event: { request, locals: {} } as unknown as RequestEvent, resolve })).json();
      };
      expect(await send()).toMatchObject({ outcome: 'applied warn' });
      expect(await send()).toMatchObject({ duplicate: true });
      current = other.ts;
      expect(await send()).toMatchObject({ outcome: 'applied warn' });
    } finally {
      await other.ts.close();
    }
  });

  it('throws on a request while the getter returns nothing', async () => {
    const handle = tskitHandle(() => undefined as never, { getUser: () => null });
    await expect(handle({ event: event('/tskit/api/config'), resolve })).rejects.toThrow(/getter returned nothing/);
  });

  it('throws at creation for a basePath no request path can match', () => {
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a\\b']) {
      expect(() => tskitHandle(app.ts, { getUser: () => null, basePath }), basePath).toThrow(/can't match a request path/);
      expect(() => tskitHandle(() => app.ts, { getUser: () => null, basePath }), basePath).toThrow(/can't match a request path/);
    }
  });
});
