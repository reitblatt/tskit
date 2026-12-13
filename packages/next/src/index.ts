/// <reference path="./next-navigation.d.ts" />
import { type AnyTrustSafety, createFetchHandler, type FetchHandler, type FetchUser } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';
// The specifier Next.js's bundler resolves for the route's layer: see next-navigation.d.ts.
import { forbidden } from 'next/navigation';

type MaybePromise<T> = T | Promise<T>;

/**
 * The app's TrustSafety, or a function that returns it: an app that starts tskit asynchronously
 * (migrations, `ts.ready()`) passes its getter, which the handlers call on every request.
 */
export type TrustSafetySource<TS extends AnyTrustSafety = AnyTrustSafety> = TS | (() => MaybePromise<TS>);

/** A route handler's second argument: the catch-all segment's params. */
export interface RouteContext {
  params: Promise<Record<string, string | string[] | undefined>>;
}

export type RouteHandler = (request: Request, context: RouteContext) => Promise<Response>;

export interface RouteHandlers {
  GET: RouteHandler;
  POST: RouteHandler;
  PUT: RouteHandler;
  PATCH: RouteHandler;
  DELETE: RouteHandler;
}

export interface RouteHandlersOptions {
  /**
   * Your auth: who is making this request. Every `{basePath}/api` route authorizes against it. It
   * runs in the route handler, so `cookies()` and `headers()` from `next/headers` work in it.
   */
  getUser: (request: Request, context: RouteContext) => MaybePromise<FetchUser>;
  /**
   * Where the catch-all route is: `/tskit` (the default) for `app/tskit/[...path]/route.ts`.
   * Normalized as `createFetchHandler` does; a value no request path can match throws here.
   */
  basePath?: string;
}

const resolve = <TS extends AnyTrustSafety>(ts: TrustSafetySource<TS>): MaybePromise<TS> => (typeof ts === 'function' ? ts() : ts);

/**
 * tskit's routes as a catch-all route handler, `app/tskit/[...path]/route.ts`:
 *
 *   export const { GET, POST, PUT, PATCH, DELETE } = createRouteHandlers(tskit, { getUser });
 *
 *   POST {basePath}/webhook   every Coop callback (exact raw bytes, at most 1 MB)
 *   {basePath}/api/*          JSON API for the UI components (`ts.http`), as `createFetchHandler`
 *   GET  {basePath}/ui/*      the Web Components bundle (`createUiServer`)
 *
 * Anything else under `basePath` is a JSON 404. Next.js answers HEAD from GET, and OPTIONS itself.
 */
export function createRouteHandlers(ts: TrustSafetySource, opts: RouteHandlersOptions): RouteHandlers {
  // Throws here for a basePath no request path can match, as createFetchHandler would.
  const ui = createUiServer({ basePath: opts.basePath });
  const fetchOpts = { getUser: opts.getUser, basePath: opts.basePath };
  const handlers = new WeakMap<AnyTrustSafety, FetchHandler<RouteContext>>();

  const handle: RouteHandler = async (request, context) => {
    const instance = await resolve(ts);
    let tskit = handlers.get(instance);
    if (!tskit) handlers.set(instance, (tskit = createFetchHandler(instance, fetchOpts)));
    return (await tskit(request, context)) ?? ui(request) ?? Response.json({ error: 'Not found' }, { status: 404 });
  };
  return { GET: handle, POST: handle, PUT: handle, PATCH: handle, DELETE: handle };
}

/**
 * Stops a suspended user: calls Next.js's `forbidden()`, which renders `forbidden.tsx` in a page or
 * server action and answers an empty 403 in a route handler. Needs `experimental.authInterrupts`
 * in `next.config`. A signed-out user (`null`) passes: check sign-in first.
 */
export async function requireActive(ts: TrustSafetySource, user: FetchUser): Promise<void> {
  if (!user) return;
  const instance = await resolve(ts);
  if (!(await instance.isActive(instance.ref(instance.userEntity, String(user.id))))) forbidden();
}
