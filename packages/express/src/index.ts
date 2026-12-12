import { type AnyTrustSafety, normalizeBasePath, refuseContentType } from '@tskit/core';
import { uiDir } from '@tskit/ui';
import express, { type ErrorRequestHandler, type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';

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

/** `ts.http.handle`'s 415, before `express.json()` reads the body of a request it will refuse. */
const requireJson: RequestHandler = (req, res, next) => {
  const refused = refuseContentType(req.method, req.get('content-type'));
  if (refused) {
    res.status(refused.status).json(refused.body);
    return;
  }
  next();
};

/** A body parser's error as `{ error }` JSON with its status, as `createFetchHandler` answers it. */
const bodyError: ErrorRequestHandler = (err: { status?: unknown; expose?: unknown; type?: unknown; message?: unknown }, _req, res, _next) => {
  const status = typeof err?.status === 'number' ? err.status : 500;
  if (status >= 500 || err.expose !== true) {
    console.error('[tskit]', err);
    res.status(500).json({ error: 'Something went wrong' });
    return;
  }
  const error = err.type === 'entity.parse.failed' ? 'Invalid JSON' : err.type === 'entity.too.large' ? 'Payload too large' : String(err.message);
  res.status(status).json({ error });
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
 * Paths match case-sensitively, and a body the parsers refuse (too large, invalid JSON, an
 * unsupported content encoding) answers `{ error }` JSON with its status, as `createFetchHandler`.
 */
export function tskitRouter(ts: AnyTrustSafety, opts: RouterOptions): Router {
  // Normalized as createFetchHandler does, then escaped so Express reads it as literal text.
  const base = normalizeBasePath(opts.basePath).replace(/[{}()[\]+?!:*\\]/g, '\\$&');
  // Case-sensitive, as createFetchHandler matches paths.
  const router = express.Router({ caseSensitive: true });

  router.post(
    `${base}/webhook`,
    express.raw({ type: () => true, limit: '1mb' }),
    bodyError,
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

  router.use(`${base}/api`, requireJson, express.json({ limit: '64kb' }), bodyError, (req: Request, res: Response) => {
    (async () => {
      const result = await ts.http.handle({
        method: req.method,
        path: req.path,
        query: req.query,
        body: req.body,
        user: await opts.getUser(req),
        contentType: req.get('content-type'),
      });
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
