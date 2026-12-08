import type { AnyTrustSafety, EntityRef } from '@tskit/core';
import { TsError } from '@tskit/core';
import { uiDir } from '@tskit/ui';
import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';

export type GetUser = (req: Request) => { id: string } | null | undefined | Promise<{ id: string } | null | undefined>;

export interface RouterOptions {
  /** Your auth: who is making this request. Every /tskit/api route authorizes against it. */
  getUser: GetUser;
  /** Mount point. Default `/tskit`. */
  basePath?: string;
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) =>
    fn(req, res).catch(next);

function sendError(res: Response, e: unknown): void {
  if (e instanceof TsError) {
    res.status(e.status).json({ error: e.message, code: e.code });
    return;
  }
  console.error('[tskit api]', e);
  res.status(500).json({ error: 'Something went wrong' });
}

/**
 * `app.use(tskitRouter(ts, { getUser }))`, before any body parser:
 *   POST {base}/webhook        every Coop callback (raw body, signature verified)
 *   {base}/api/*               JSON API for the UI components
 *   GET  {base}/ui/elements.js the Web Components bundle
 */
export function tskitRouter(ts: AnyTrustSafety, opts: RouterOptions): Router {
  const base = (opts.basePath ?? '/tskit').replace(/\/$/, '');
  const router = express.Router();

  router.post(
    `${base}/webhook`,
    express.raw({ type: () => true, limit: '1mb' }),
    wrap(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) {
        res.status(500).json({ error: 'raw body unavailable: mount tskitRouter before any body parser' });
        return;
      }
      const result = await ts.handleWebhook({ rawBody: req.body, signature: req.get('coop-signature') });
      res.status(result.status).json(result.body);
    }),
  );

  router.use(`${base}/ui`, express.static(uiDir, { index: false, fallthrough: false }));

  const api = express.Router();
  api.use(express.json({ limit: '64kb' }));
  const userOf = async (req: Request): Promise<EntityRef | null> => {
    const u = await opts.getUser(req);
    return u ? ts.ref(ts.userEntity, u.id) : null;
  };
  const authed =
    (fn: (user: EntityRef, req: Request, res: Response) => Promise<unknown> | unknown): RequestHandler =>
    (req, res) => {
      (async () => {
        const user = await userOf(req);
        if (!user) {
          res.status(401).json({ error: 'Sign in first' });
          return;
        }
        await fn(user, req, res);
      })().catch((e) => sendError(res, e));
    };

  api.get('/config', (_req, res) => {
    res.json({ policies: ts.policyList().map(({ key, label }) => ({ key, label })) });
  });

  api.get(
    '/me',
    authed((user, _req, res) => {
      const status = ts.status(user);
      const suspension = status.enforcements.filter((e) => e.state === 'suspended').at(-1);
      res.json({
        user: { id: user.id },
        active: status.state !== 'suspended',
        suspension: suspension ? { enforcementId: suspension.id, policies: suspension.policies } : null,
        unread: ts.inbox(user).unreadCount(),
      });
    }),
  );

  api.get(
    '/me/reports',
    authed((user, _req, res) => res.json({ reports: ts.reportsBy(user) })),
  );
  api.get(
    '/me/notifications',
    authed((user, req, res) => res.json({ notifications: ts.inbox(user).list(Number(req.query.limit) || 100), unread: ts.inbox(user).unreadCount() })),
  );
  api.post(
    '/me/notifications/read',
    authed((user, _req, res) => {
      ts.inbox(user).markAllRead();
      res.json({ ok: true });
    }),
  );
  api.get(
    '/me/enforcements',
    authed((user, _req, res) => res.json({ enforcements: ts.enforcementsFor(user) })),
  );

  api.post(
    '/reports',
    authed(async (user, req, res) => {
      const target = typeof req.body?.target === 'string' ? ts.parseRef(req.body.target) : null;
      if (!target) throw new TsError('invalid', 'Unknown report target');
      const report = await ts.report({ reporter: user, target, policy: String(req.body.policy ?? ''), details: String(req.body.details ?? '') });
      res.status(201).json({ report: ts.reportsBy(user).find((r) => r.id === report.id) });
    }),
  );

  api.post(
    '/appeals',
    authed(async (user, req, res) => {
      const appeal = await ts.appeal({ user, enforcementId: String(req.body?.enforcement ?? ''), reason: String(req.body?.reason ?? '') });
      res.status(201).json({ appeal: { id: appeal.id, status: appeal.status } });
    }),
  );

  api.get(
    '/status/:ref',
    wrap(async (req, res) => {
      const ref = ts.parseRef(String(req.params.ref));
      if (!ref) {
        res.status(404).json({ error: 'Unknown item' });
        return;
      }
      const user = await userOf(req);
      const status = ts.status(ref);
      const owner = Boolean(user && (await ts.ownerOf(ref)) === user.id);
      // Only the owner learns why; everyone else just sees the state.
      res.json(owner ? { ...status, owner } : { ref: status.ref, state: status.state, owner });
    }),
  );

  api.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
  router.use(`${base}/api`, api);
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
      if (!user || ts.isActive(ts.ref(ts.userEntity, user.id))) return next();
      if (opts.onBlocked) return opts.onBlocked(req, res);
      res.status(403).type('text').send('Your account is suspended.');
    })().catch(next);
  };
}
