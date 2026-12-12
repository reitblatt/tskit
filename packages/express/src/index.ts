import { type AnyTrustSafety, normalizeBasePath } from '@tskit/core';
import { uiDir } from '@tskit/ui';
import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';

export type GetUser = (req: Request) => { id: string } | null | undefined | Promise<{ id: string } | null | undefined>;

export interface RouterOptions {
  /** Your auth: who is making this request. Every `{basePath}/api` route authorizes against it. */
  getUser: GetUser;
  /**
   * Mount point. Default `/tskit`. Normalized as `createFetchHandler` does: a leading slash is
   * added and trailing ones dropped; a value no request path can match throws here.
   */
  basePath?: string;
}

/**
 * Every request but GET and HEAD must say `Content-Type: application/json`, with or without a
 * body; anything else is a 415 and never reaches the API. A cross-site page can send that header
 * only after a CORS preflight, which the API doesn't grant, so it can't change a signed-in user's
 * state: not with a form, a no-cors `fetch` or `navigator.sendBeacon`.
 */
const requireJson: RequestHandler = (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if ((req.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json') {
    res.status(415).json({ error: 'Send JSON: Content-Type application/json' });
    return;
  }
  next();
};

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) =>
    fn(req, res).catch(next);

/**
 * `app.use(tskitRouter(ts, { getUser }))`, before any body parser:
 *   POST {base}/webhook        every Coop callback (raw body, signature verified)
 *   {base}/api/*               JSON API for the UI components (`ts.http`)
 *   GET  {base}/ui/elements.js the Web Components bundle
 */
export function tskitRouter(ts: AnyTrustSafety, opts: RouterOptions): Router {
  // Normalized as createFetchHandler does, then escaped so Express reads it as literal text.
  const base = normalizeBasePath(opts.basePath).replace(/[{}()[\]+?!:*\\]/g, '\\$&');
  const router = express.Router();

  router.post(
    `${base}/webhook`,
    express.raw({ type: () => true, limit: '1mb' }),
    wrap(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) {
        res.status(500).json({ error: 'raw body unavailable: mount tskitRouter before any body parser' });
        return;
      }
      const result = await ts.handleWebhook({ rawBody: req.body, signature: req.get('coop-signature'), deliveryId: req.get('coop-delivery-id') });
      res.status(result.status).json(result.body);
    }),
  );

  router.use(`${base}/ui`, express.static(uiDir, { index: false, fallthrough: false }));

  router.use(`${base}/api`, requireJson, express.json({ limit: '64kb' }), (req, res) => {
    (async () => {
      const result = await ts.http.handle({ method: req.method, path: req.path, query: req.query, body: req.body, user: await opts.getUser(req) });
      res.status(result.status).json(result.body);
    })().catch((e) => {
      console.error('[tskit api]', e);
      res.status(500).json({ error: 'Something went wrong' });
    });
  });
  return router;
}

export interface RequireActiveOptions {
  getUser: GetUser;
  /** Paths suspended users can still use (e.g. account and appeal pages). Strings match as prefixes. */
  except?: (string | RegExp)[];
  onBlocked?: (req: Request, res: Response) => void;
}

/** Blocks suspended users. Use per route, or app-wide with `except` for account and appeal routes. */
export function requireActive(ts: AnyTrustSafety, opts: RequireActiveOptions): RequestHandler {
  const except = opts.except ?? [];
  return (req: Request, res: Response, next: NextFunction) => {
    (async () => {
      if (except.some((p) => (typeof p === 'string' ? req.path.startsWith(p) : p.test(req.path)))) return next();
      const user = await opts.getUser(req);
      if (!user || (await ts.isActive(ts.ref(ts.userEntity, user.id)))) return next();
      if (opts.onBlocked) return opts.onBlocked(req, res);
      res.status(403).type('text').send('Your account is suspended.');
    })().catch(next);
  };
}
