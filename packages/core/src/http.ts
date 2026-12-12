import { TsError } from './errors.js';
import type { EntityRef } from './refs.js';
import type { AnyTrustSafety } from './trust-safety.js';

export interface HttpRequest {
  method: string;
  /** Below the API's mount point: `/me`, `/status/post%3Ap1`. */
  path: string;
  query?: Record<string, unknown>;
  /** Parsed JSON body. */
  body?: unknown;
  /** The signed-in user, from the app's auth. */
  user?: { id: string } | null;
  /**
   * The request's `Content-Type` header, as sent. Every method but GET and HEAD needs
   * `application/json` in a `utf-*` charset, body or not; anything else is a 415.
   */
  contentType?: string | null;
}

export interface HttpResponse {
  status: number;
  body: unknown;
}

/**
 * For a request typed `contentType`: its JSON `charset`, lower-case (`utf-8` if it has none or an
 * empty one), and the `TextDecoder` encoding for it; or, for any other type or charset, the error
 * of the 415 to answer. As `express.json()`: only `utf-*` charsets, here the ones `TextDecoder`
 * knows (`utf-8`, `utf-16`, `utf-16le`, `utf-16be`), and other charsets are refused with its
 * message. `ts.http.handle` and `createFetchHandler` both check with it.
 */
export function jsonContentType(contentType: string | null | undefined): { charset: string; encoding: string } | { error: string } {
  const [type, ...params] = (contentType ?? '').split(';');
  if (type!.trim().toLowerCase() !== 'application/json') return { error: 'Send JSON: Content-Type application/json' };
  let charset = 'utf-8';
  for (const param of params) {
    const eq = param.indexOf('=');
    if (eq < 0 || param.slice(0, eq).trim().toLowerCase() !== 'charset') continue;
    charset = param.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1').toLowerCase() || 'utf-8';
    break;
  }
  let encoding: string | undefined;
  try {
    if (charset.startsWith('utf-')) encoding = new TextDecoder(charset).encoding;
  } catch {
    // An unknown label.
  }
  return encoding ? { charset, encoding } : { error: `unsupported charset "${charset.toUpperCase()}"` };
}

/**
 * The 415 for a request `ts.http.handle` won't take: any method but GET and HEAD not typed JSON. A
 * cross-site page can send `Content-Type: application/json` only after a CORS preflight, which the
 * API doesn't grant, so it can't change a signed-in user's state: not with a form, a no-cors
 * `fetch` or `navigator.sendBeacon`.
 */
export function refuseContentType(method: string, contentType: string | null | undefined): HttpResponse | null {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD') return null;
  const type = jsonContentType(contentType);
  return 'error' in type ? { status: 415, body: { error: type.error } } : null;
}

type Route = { method: string; path: RegExp; auth: boolean; run: (ts: AnyTrustSafety, req: HttpRequest, user: EntityRef, params: string[]) => Promise<HttpResponse> | HttpResponse };

const ok = (body: unknown, status = 200): HttpResponse => ({ status, body });
const NOT_FOUND: HttpResponse = { status: 404, body: { error: 'Not found' } };
const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

const ROUTES: Route[] = [
  { method: 'GET', path: /^\/config$/, auth: false, run: (ts) => ok({ policies: ts.policyList().map(({ key, label }) => ({ key, label })) }) },
  { method: 'GET', path: /^\/me$/, auth: true, run: async (ts, _r, user) => ok(await ts.me(user)) },
  { method: 'GET', path: /^\/me\/reports$/, auth: true, run: async (ts, _r, user) => ok({ reports: await ts.reportsBy(user) }) },
  {
    method: 'GET',
    path: /^\/me\/notifications$/,
    auth: true,
    run: async (ts, req, user) => {
      if (!ts.hasInbox) return NOT_FOUND;
      const limit = Number(req.query?.limit) || undefined;
      return ok({ notifications: await ts.inbox(user).list(limit), unread: await ts.inbox(user).unreadCount() });
    },
  },
  {
    method: 'POST',
    path: /^\/me\/notifications\/read$/,
    auth: true,
    run: async (ts, _r, user) => {
      if (!ts.hasInbox) return NOT_FOUND;
      await ts.inbox(user).markAllRead();
      return ok({ ok: true });
    },
  },
  { method: 'GET', path: /^\/me\/enforcements$/, auth: true, run: async (ts, _r, user) => ok({ enforcements: await ts.enforcementsFor(user) }) },
  {
    method: 'POST',
    path: /^\/reports$/,
    auth: true,
    run: async (ts, req, user) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const target = typeof b.target === 'string' ? ts.parseRef(b.target) : null;
      if (!target) throw new TsError('invalid', 'Unknown report target');
      const report = await ts.report({ reporter: user, target, policy: str(b.policy), details: str(b.details) });
      return ok({ report: (await ts.reportsBy(user)).find((r) => r.id === report.id) }, 201);
    },
  },
  {
    method: 'POST',
    path: /^\/appeals$/,
    auth: true,
    run: async (ts, req, user) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const appeal = await ts.appeal({ user, enforcementId: str(b.enforcement), reason: str(b.reason) });
      return ok({ appeal: { id: appeal.id, status: appeal.status } }, 201);
    },
  },
  {
    method: 'GET',
    path: /^\/status\/([^/]+)$/,
    auth: true,
    run: async (ts, _r, user, [raw]) => {
      let ref: EntityRef | null = null;
      try {
        ref = ts.parseRef(decodeURIComponent(raw!));
      } catch {
        ref = null;
      }
      // Only the owner learns why; others the app's `canView` allows see just the state. Anything
      // else answers like a missing item, so the endpoint doesn't reveal hidden items.
      const access = ref ? await ts.canView(user, ref) : false;
      if (!ref || !access) return { status: 404, body: { error: 'Unknown item' } };
      const status = await ts.status(ref);
      return ok(access === 'owner' ? { ...status, owner: true } : { ref: status.ref, state: status.state, owner: false });
    },
  },
];

/** `ts.http.handle()`: the route table of the JSON API. */
export async function handleHttp(ts: AnyTrustSafety, req: HttpRequest): Promise<HttpResponse> {
  const refused = refuseContentType(req.method, req.contentType);
  if (refused) return refused;
  const method = req.method.toUpperCase();
  const path = req.path.replace(/\/+$/, '') || '/';
  for (const route of ROUTES) {
    const m = route.path.exec(path);
    if (!m || route.method !== method) continue;
    try {
      if (!route.auth) return await route.run(ts, req, undefined as never, []);
      if (!req.user?.id) return { status: 401, body: { error: 'Sign in first' } };
      return await route.run(ts, req, ts.ref(ts.userEntity, String(req.user.id)), m.slice(1));
    } catch (e) {
      if (e instanceof TsError) return { status: e.status, body: { error: e.message, code: e.code } };
      console.error('[tskit api]', e);
      return { status: 500, body: { error: 'Something went wrong' } };
    }
  }
  return NOT_FOUND;
}
