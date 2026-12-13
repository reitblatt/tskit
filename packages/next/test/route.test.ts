// @tskit/next: route handlers called as Next.js calls them, (Request, { params }), on a real TrustSafety.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { unstable_rethrow } from 'next/navigation.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createRouteHandlers, requireActive, type RouteContext } from '@tskit/next';

import { actionBody, makeApp, signBody } from '../../core/test/harness.js';

const app = await makeApp();
afterAll(() => app.ts.close());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ORIGIN = 'http://app.test';
const context = (path: string): RouteContext => ({ params: Promise.resolve({ path: path.split('/').filter(Boolean).slice(1) }) });

/** The signed-in user is the `x-user` header. */
const getUser = (request: Request) => {
  const id = request.headers.get('x-user');
  return id ? { id } : null;
};
const routes = createRouteHandlers(app.ts, { getUser });

/** `routes[method]` for `path`, as Next.js would dispatch it to `app/tskit/[...path]/route.ts`. */
function call(path: string, init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; user?: string; body?: RequestInit['body']; json?: unknown; headers?: Record<string, string> } = {}, handlers = routes) {
  const method = init.method ?? (init.body !== undefined || init.json !== undefined ? 'POST' : 'GET');
  const headers = { ...(init.json !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.user ? { 'x-user': init.user } : {}), ...init.headers };
  const body = init.json !== undefined ? JSON.stringify(init.json) : init.body;
  return handlers[method](new Request(`${ORIGIN}${path}`, { method, headers, body }), context(path));
}

describe('createRouteHandlers', () => {
  it('verifies webhooks against the exact raw bytes and passes Coop-Delivery-Id through', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true, reason: 'next webhook' });
    expect((await call('/tskit/webhook', { body })).status).toBe(401);
    expect((await call('/tskit/webhook', { body, headers: { 'coop-signature': signBody(`${body}\n`) } })).status).toBe(401);
    const send = () => call('/tskit/webhook', { body, headers: { 'coop-signature': signBody(body), 'coop-delivery-id': 'next-1' } });
    expect(await (await send()).json()).toMatchObject({ ok: true, outcome: 'applied warn', eventId: 'next-1' });
    expect(await (await send()).json()).toMatchObject({ ok: true, duplicate: true, eventId: 'next-1' });
    expect((await call('/tskit/webhook')).status).toBe(405);
  });

  it('answers the JSON API as the user getUser returns, with the request and the route context', async () => {
    const seen: [string, unknown][] = [];
    const handlers = createRouteHandlers(app.ts, {
      getUser: async (request, ctx) => {
        seen.push([new URL(request.url).pathname, await ctx.params]);
        return getUser(request);
      },
    });
    expect((await call('/tskit/api/me', {}, handlers)).status).toBe(401);
    const created = await call('/tskit/api/reports', { user: 'u_rep', json: { target: 'post:p_1', policy: 'spam', details: 'ads' } }, handlers);
    expect(created.status).toBe(201);
    expect(((await created.json()) as { report: unknown }).report).toMatchObject({ target: 'post:p_1', statusLabel: 'Under review' });
    expect(((await (await call('/tskit/api/me/reports', { user: 'u_rep' }, handlers)).json()) as { reports: unknown[] }).reports).toHaveLength(1);
    expect(seen[0]).toEqual(['/tskit/api/me', { path: ['api', 'me'] }]);
    // The undecoded path reaches ts.http, which decodes the ref itself.
    expect((await call('/tskit/api/status/user%3Au_rep', { user: 'u_rep' })).status).toBe(200);
  });

  it('answers 415 to a write not typed JSON without reading its body or asking who the user is', async () => {
    const asked = vi.fn(getUser);
    const handlers = createRouteHandlers(app.ts, { getUser: asked });
    for (const init of [{ body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } }, { body: '{}', headers: { 'content-type': 'text/plain' } }, { method: 'DELETE' as const }]) {
      const res = await call('/tskit/api/me/notifications/read', { user: 'u_csrf', ...init }, handlers);
      expect(res.status, JSON.stringify(init)).toBe(415);
      expect(await res.json()).toEqual({ error: 'Send JSON: Content-Type application/json' });
    }
    expect(asked).not.toHaveBeenCalled();
    expect((await call('/tskit/api/me/notifications/read', { user: 'u_csrf', json: {} }, handlers)).status).toBe(200);
  });

  it('limits bodies: 64 kB for the API, 1 MB for the webhook; and refuses invalid JSON', async () => {
    for (const [label, res, status, error] of [
      ['API past 64 kB', await call('/tskit/api/reports', { user: 'u_rep', json: { details: 'x'.repeat(64 * 1024) } }), 413, 'Payload too large'],
      ['webhook past 1 MB', await call('/tskit/webhook', { body: new Uint8Array(1024 * 1024 + 1) }), 413, 'Payload too large'],
      ['invalid JSON', await call('/tskit/api/reports', { user: 'u_rep', body: '{"a":', headers: { 'content-type': 'application/json' } }), 400, 'Invalid JSON'],
    ] as const) {
      expect(res.status, label).toBe(status);
      expect(await res.json(), label).toEqual({ error });
    }
  });

  it('serves the Web Components bundle and answers other paths with a JSON 404', async () => {
    const res = await call('/tskit/ui/elements.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(await res.text()).toContain('customElements.define');
    expect((await call('/tskit/ui/elements.js', { method: 'POST', json: {} })).status).toBe(405);
    for (const path of ['/tskit/ui/nope.js', '/tskit/ui/../package.json', '/tskit/other', '/tskit/API/me', '/tskit/Webhook']) {
      const missing = await call(path);
      expect(missing.status, path).toBe(404);
      expect(missing.headers.get('content-type') ?? '', path).not.toMatch(/javascript/);
    }
    expect(await (await call('/tskit/other')).json()).toEqual({ error: 'Not found' });
  });

  it('answers HEAD through GET, as Next.js calls it without a HEAD export: the bundle, not the API', async () => {
    const res = await routes.GET(new Request(`${ORIGIN}/tskit/ui/elements.js`, { method: 'HEAD' }), context('/tskit/ui/elements.js'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(res.body).toBeNull();
    // Current behaviour, not a goal: ts.http routes the API for GET only.
    const api = await routes.GET(new Request(`${ORIGIN}/tskit/api/me`, { method: 'HEAD', headers: { 'x-user': 'u_rep' } }), context('/tskit/api/me'));
    expect(api.status).toBe(404);
  });

  it('mounts under basePath', async () => {
    const handlers = createRouteHandlers(app.ts, { getUser: () => ({ id: 'u_base' }), basePath: 'mod/' });
    expect((await call('/mod/api/me', {}, handlers)).status).toBe(200);
    expect((await call('/mod/ui/elements.js', {}, handlers)).status).toBe(200);
    expect((await call('/tskit/api/me', {}, handlers)).status).toBe(404);
    expect((await call('/tskit/ui/elements.js', {}, handlers)).status).toBe(404);
  });

  it('throws at creation for a basePath no request path can match', () => {
    for (const basePath of ['/a?b', '/a#b', '/a/../b']) {
      expect(() => createRouteHandlers(app.ts, { getUser, basePath }), basePath).toThrow(/basePath/);
      expect(() => createRouteHandlers(async () => app.ts, { getUser, basePath }), basePath).toThrow(/basePath/);
    }
  });

  it('takes a getter for an instance started asynchronously, and resolves it on each request', async () => {
    const source = vi.fn(async () => app.ts);
    const handlers = createRouteHandlers(source, { getUser });
    expect((await call('/tskit/api/me', { user: 'u_rep' }, handlers)).status).toBe(200);
    expect((await call('/tskit/api/me', { user: 'u_rep' }, handlers)).status).toBe(200);
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('answers a getter that fails with a JSON 500, logged, and still serves the bundle', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handlers = createRouteHandlers(
      async () => {
        throw new Error('database down');
      },
      { getUser },
    );
    for (const path of ['/tskit/api/me', '/tskit/webhook', '/tskit/other']) {
      const res = await call(path, { method: path === '/tskit/webhook' ? 'POST' : 'GET' }, handlers);
      expect([res.status, await res.json()], path).toEqual([500, { error: 'Something went wrong' }]);
    }
    expect(log).toHaveBeenCalledWith('[tskit]', expect.objectContaining({ message: 'database down' }));
    expect((await call('/tskit/ui/elements.js', {}, handlers)).status).toBe(200);
  });

  it('answers a failing getUser with a JSON 500, logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handlers = createRouteHandlers(app.ts, {
      getUser: () => {
        throw new Error('session store down');
      },
    });
    const res = await call('/tskit/api/me', {}, handlers);
    expect([res.status, await res.json()]).toEqual([500, { error: 'Something went wrong' }]);
    expect(log).toHaveBeenCalledWith('[tskit]', expect.objectContaining({ message: 'session store down' }));
  });
});

describe('requireActive', () => {
  // Next.js internals, with no exported equivalent: next.config's `experimental.authInterrupts` sets
  // this variable, which `forbidden()` checks; and `forbidden()`'s error is marked by this digest.
  // `unstable_rethrow` (exported) confirms it is one of Next.js's control-flow errors.
  const AUTH_INTERRUPTS = '__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS';
  const FORBIDDEN = 'NEXT_HTTP_ERROR_FALLBACK;403';
  const isNextInterrupt = (e: unknown) => {
    try {
      unstable_rethrow(e);
      return false;
    } catch {
      return true;
    }
  };

  beforeAll(async () => {
    const body = actionBody({ effect: 'suspend', item: { id: 'u_rep2', typeId: 'T_user' }, moderator: true });
    expect((await call('/tskit/webhook', { body, headers: { 'coop-signature': signBody(body) } })).status).toBe(200);
  });

  it("throws Next.js's forbidden() for a suspended user only", async () => {
    vi.stubEnv(AUTH_INTERRUPTS, 'true');
    const thrown = await requireActive(app.ts, { id: 'u_rep2' }).catch((e: unknown) => e);
    expect(thrown).toMatchObject({ digest: FORBIDDEN });
    expect(isNextInterrupt(thrown)).toBe(true);
    await expect(requireActive(async () => app.ts, { id: 'u_rep2' })).rejects.toMatchObject({ digest: FORBIDDEN });
    await expect(requireActive(app.ts, { id: 'u_rep' })).resolves.toBeUndefined();
    await expect(requireActive(app.ts, null)).resolves.toBeUndefined();
  });

  it('needs experimental.authInterrupts', async () => {
    vi.stubEnv(AUTH_INTERRUPTS, '');
    await expect(requireActive(app.ts, { id: 'u_rep2' })).rejects.toThrow(/authInterrupts/);
  });
});

describe('the built package under plain Node', () => {
  it('imports without a bundler: route handlers and requireActive work', async () => {
    const dist = new URL('../dist/index.js', import.meta.url).href;
    const script = `
      const { createRouteHandlers, requireActive } = await import(${JSON.stringify(dist)});
      const ts = { isActive: async () => false, ref: (entity, id) => ({ entity, id }), userEntity: 'user' };
      const { GET } = createRouteHandlers(ts, { getUser: () => null });
      const ui = await GET(new Request('http://app.test/tskit/ui/elements.js'), { params: Promise.resolve({}) });
      const forbidden = await requireActive(ts, { id: 'u' }).catch((e) => e);
      console.log(JSON.stringify({ ui: ui.status, digest: forbidden.digest }));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, __NEXT_EXPERIMENTAL_AUTH_INTERRUPTS: 'true' },
      timeout: 20_000,
    });
    expect(JSON.parse(stdout)).toEqual({ ui: 200, digest: 'NEXT_HTTP_ERROR_FALLBACK;403' });
  }, 30_000); // longer than the child's timeout, so a hung child is killed before the test gives up
});
