import { error, type RequestEvent } from '@sveltejs/kit';
import { type AnyTrustSafety, createFetchHandler, type FetchHandler, type FetchUser, normalizeBasePath } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';

export type GetUser = (event: RequestEvent) => FetchUser | Promise<FetchUser>;

/** SvelteKit's `Handle`, spelled out: assignable to it, and to `sequence`'s arguments. */
export type TskitHandle = (input: { event: RequestEvent; resolve: (event: RequestEvent) => Promise<Response> }) => Promise<Response>;

export interface HandleOptions {
  /**
   * Your auth: who is making this request (usually `event.locals.user`, set by a hook before
   * this one in `sequence`). Every `{basePath}/api` route authorizes against it.
   */
  getUser: GetUser;
  /**
   * Mount point. Default `/tskit`. Normalized as `createFetchHandler` does: a leading slash is
   * added and trailing ones dropped; a value no request path can match throws here. With
   * SvelteKit's `paths.base`, include it (`/app/tskit`).
   */
  basePath?: string;
}

/**
 * A `handle` hook for tskit's routes, alone or in `sequence(...)`:
 *   POST {basePath}/webhook        every Coop callback (raw body, signature verified)
 *   {basePath}/api/*               JSON API for the UI components (`ts.http`)
 *   GET  {basePath}/ui/elements.js the Web Components bundle
 * It answers those itself (`createFetchHandler` and `createUiServer`) and passes every other
 * request to `resolve`: hooks after it in `sequence` don't see tskit's requests, and nothing
 * before it may read `event.request`'s body.
 *
 * `ts` may be a function returning it, for apps that create tskit in the `init` hook. It is
 * called only for webhook and API requests, so the UI bundle, other routes and prerendering
 * don't need it: prerendering (`vite build`) runs `init` too, so return early there when
 * `building` (`$app/environment`). A webhook or API request while it returns nothing throws.
 */
export function tskitHandle(ts: AnyTrustSafety | (() => AnyTrustSafety), opts: HandleOptions): TskitHandle {
  // Throws here for a basePath no request path can match.
  const base = normalizeBasePath(opts.basePath);
  const ui = createUiServer({ basePath: base });
  const webhookPath = `${base}/webhook`;
  const apiPath = `${base}/api`;
  // The paths createFetchHandler answers; it resolves to null for any other.
  const isTskitPath = (pathname: string) => pathname.replace(/\/+$/, '') === webhookPath || pathname === apiPath || pathname.startsWith(`${apiPath}/`);

  const fetchHandler = (t: AnyTrustSafety) => createFetchHandler<RequestEvent>(t, { basePath: base, getUser: (_request, event) => opts.getUser(event) });
  let current: AnyTrustSafety | undefined;
  let handler: FetchHandler<RequestEvent> | undefined;
  const handlerFor = (): FetchHandler<RequestEvent> => {
    const t = typeof ts === 'function' ? ts() : ts;
    if (!t) throw new Error('tskitHandle: the trust-safety getter returned nothing: create tskit before the server takes requests (the init hook)');
    if (t !== current) handler = fetchHandler((current = t));
    return handler!;
  };

  return async ({ event, resolve }) => {
    const served = ui(event.request);
    if (served) return served;
    if (!isTskitPath(new URL(event.request.url).pathname)) return resolve(event);
    return (await handlerFor()(event.request, event)) ?? resolve(event);
  };
}

export interface RequireActiveOptions {
  /** Let a missing user through (returned as is) instead of a 401. */
  allowAnonymous?: boolean;
}

/**
 * For `load` functions, form actions and `+server.js` endpoints: the user if signed in and not
 * suspended. Throws `error(401)` for a missing user (unless `allowAnonymous`), `error(403)` for a
 * suspended one. Call it in each load, action and endpoint it guards: a layout's `load` doesn't
 * run for form actions or endpoints.
 */
export async function requireActive<U extends { id: string }>(ts: AnyTrustSafety, user: U | null | undefined, opts?: { allowAnonymous?: false }): Promise<U>;
export async function requireActive<U extends { id: string }>(ts: AnyTrustSafety, user: U | null | undefined, opts?: RequireActiveOptions): Promise<U | null | undefined>;
export async function requireActive<U extends { id: string }>(ts: AnyTrustSafety, user: U | null | undefined, opts: RequireActiveOptions = {}): Promise<U | null | undefined> {
  if (!user) {
    if (opts.allowAnonymous) return user;
    error(401, 'Sign in first.');
  }
  if (!(await ts.isActive(ts.ref(ts.userEntity, String(user.id))))) error(403, 'Your account is suspended.');
  return user;
}
