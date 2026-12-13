import { error, type RequestEvent } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { type AnyTrustSafety, createFetchHandler, type FetchHandler, type FetchUser } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';

export type GetUser = (event: RequestEvent) => FetchUser | Promise<FetchUser>;

export interface HandleOptions {
  /**
   * Your auth: who is making this request (usually `event.locals.user`, set by a hook before
   * this one in `sequence`). Every `{basePath}/api` route authorizes against it.
   */
  getUser: GetUser;
  /**
   * Mount point. Default `/tskit`. Normalized as `createFetchHandler` does: a leading slash is
   * added and trailing ones dropped; a value no request path can match throws here.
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
 * `ts` may be a function returning it, for apps that create tskit in the `init` hook: it is
 * called per request, so it may be unset until the server takes requests.
 */
export function tskitHandle(ts: AnyTrustSafety | (() => AnyTrustSafety), opts: HandleOptions): Handle {
  // Throws here for a basePath no request path can match, with a getter too (createFetchHandler
  // normalizes it alike).
  const ui = createUiServer({ basePath: opts.basePath });
  const fetchHandler = (t: AnyTrustSafety) => createFetchHandler<RequestEvent>(t, { basePath: opts.basePath, getUser: (_request, event) => opts.getUser(event) });
  let current: AnyTrustSafety | undefined;
  let handler: FetchHandler<RequestEvent> | undefined;
  if (typeof ts !== 'function') handler = fetchHandler((current = ts));

  return async ({ event, resolve }) => {
    if (typeof ts === 'function') {
      const t = ts();
      if (!t) throw new Error('tskitHandle: the trust-safety getter returned nothing: create tskit before the server takes requests (the init hook)');
      if (t !== current) handler = fetchHandler((current = t));
    }
    return (await handler!(event.request, event)) ?? ui(event.request) ?? resolve(event);
  };
}

/**
 * For `load` functions, form actions and `+server.js` endpoints: throws `error(403)` if `user` is
 * suspended, else returns it. A missing user passes: require sign-in first.
 */
export async function requireActive<U extends { id: string }>(ts: AnyTrustSafety, user: U): Promise<U>;
export async function requireActive<U extends { id: string }>(ts: AnyTrustSafety, user: U | null | undefined): Promise<U | null | undefined>;
export async function requireActive<U extends { id: string }>(ts: AnyTrustSafety, user: U | null | undefined): Promise<U | null | undefined> {
  if (user && !(await ts.isActive(ts.ref(ts.userEntity, String(user.id))))) error(403, 'Your account is suspended.');
  return user;
}
