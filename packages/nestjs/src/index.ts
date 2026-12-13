import {
  All,
  type CanActivate,
  Controller,
  type DynamicModule,
  type ExecutionContext,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  type InjectionToken,
  Logger,
  Module,
  type ModuleMetadata,
  NotFoundException,
  type OptionalFactoryDependency,
  Post,
  Req,
  Res,
  SetMetadata,
  type Type,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type AnyTrustSafety, normalizeBasePath, refuseContentType } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';
import express, { type Request, type RequestHandler, type Response } from 'express';

export type GetUser = (req: Request) => { id: string } | null | undefined | Promise<{ id: string } | null | undefined>;

export interface TskitOptions {
  /** The instance from `createTrustSafety`. */
  trustSafety: AnyTrustSafety;
  /** Your auth: who is making this request. Every `{basePath}/api` route and `RequireActiveGuard` use it. */
  getUser: GetUser;
}

export interface TskitModuleOptions extends TskitOptions {
  /**
   * Mount point, below Nest's global prefix if the app sets one. Default `/tskit`. Normalized as
   * `createFetchHandler` does: a leading slash is added and trailing ones dropped; a value no
   * request path can match throws here.
   */
  basePath?: string;
}

export interface TskitModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  /** As `TskitModuleOptions.basePath`: the routes are declared before `useFactory` runs. */
  basePath?: string;
  inject?: (InjectionToken | OptionalFactoryDependency)[];
  useFactory: (...args: any[]) => TskitOptions | Promise<TskitOptions>;
}

const TSKIT_OPTIONS = Symbol('TskitOptions');
const ALLOW_SUSPENDED = 'tskit:allowSuspended';

const logger = new Logger('tskit');

/** A body parser's error as `{ error }` JSON with its status, as `createFetchHandler` answers it. */
function sendBodyError(res: Response, err: { status?: unknown; expose?: unknown; type?: unknown; message?: unknown }) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  if (status >= 500 || err.expose !== true) {
    logger.error(err);
    res.status(500).json({ error: 'Something went wrong' });
    return;
  }
  const error = err.type === 'entity.parse.failed' ? 'Invalid JSON' : err.type === 'entity.too.large' ? 'Payload too large' : String(err.message);
  res.status(status).json({ error });
}

/** Runs `parser`; `false` once it has answered the request with its error. */
const parse = (parser: RequestHandler, req: Request, res: Response) =>
  new Promise<boolean>((resolve) =>
    parser(req, res, (err?: unknown) => {
      if (err) sendBodyError(res, err as Parameters<typeof sendBodyError>[1]);
      resolve(!err);
    }),
  );

const rawParser = express.raw({ type: () => true, limit: '1mb' });
const jsonParser = express.json({ limit: '64kb' });

/**
 * The request path below `prefix`, which the route matched just before its `{*path}` wildcard
 * (`segments`, from `req.params`): `null` when the path spells `prefix` in another case, as Express
 * routes match case-insensitively by default and `createFetchHandler` doesn't. Undecoded, as
 * tskit decodes refs in it itself. Anything before `prefix` is Nest's global prefix.
 */
function below(req: Request, prefix: string, segments: unknown): string | null {
  const n = Array.isArray(segments) ? segments.length : 0;
  // Without a wildcard Express allows one trailing slash; with one, the wildcard holds it.
  const parts = (n ? req.path : req.path.replace(/\/$/, '')).split('/');
  if (!parts.slice(0, parts.length - n).join('/').endsWith(prefix)) return null;
  return `/${parts.slice(parts.length - n).join('/')}`;
}

/**
 * `{base}` as Nest's Express router pattern: route syntax is escaped, so it matches as plain text.
 * An empty base leaves the routes at the root (or the global prefix).
 */
const routeOf = (base: string) => base.replace(/[{}()[\]+?!:*\\]/g, '\\$&');

function tskitController(basePath: string | undefined): Type {
  const base = normalizeBasePath(basePath);
  const route = routeOf(base);
  // The bundle's file names, served from `@tskit/ui/serve`'s embedded copy (it survives bundling).
  const ui = createUiServer({ basePath: '/' });

  @Controller()
  class TskitController {
    constructor(@Inject(TSKIT_OPTIONS) private readonly opts: TskitOptions) {}

    /** Every Coop callback: the signature covers the exact bytes. */
    @Post(`${route}/webhook`)
    async webhook(@Req() req: Request & { rawBody?: Buffer }, @Res() res: Response) {
      if (!req.path.replace(/\/$/, '').endsWith(`${base}/webhook`)) throw new NotFoundException();
      try {
        if (!(await parse(rawParser, req, res))) return;
        // Nest's own JSON parser reads the body first unless the app is created with
        // `bodyParser: false`; with `rawBody: true` it keeps the bytes.
        const rawBody = Buffer.isBuffer(req.body) ? req.body : req.rawBody;
        if (!Buffer.isBuffer(rawBody)) {
          res.status(500).json({ error: 'raw body unavailable: create the Nest app with `bodyParser: false` or `rawBody: true`' });
          return;
        }
        const result = await this.opts.trustSafety.handleWebhook({ rawBody, signature: req.get('coop-signature'), deliveryId: req.get('coop-delivery-id') });
        res.status(result.status).json(result.body);
      } catch (e) {
        logger.error(e);
        res.status(500).json({ error: 'Something went wrong' });
      }
    }

    /** The JSON API the `@tskit/ui` elements call (`ts.http`). */
    @All(`${route}/api{/*path}`)
    async api(@Req() req: Request, @Res() res: Response) {
      const path = below(req, `${base}/api`, req.params.path);
      if (path === null) throw new NotFoundException();
      try {
        const contentType = req.get('content-type');
        // ts.http.handle refuses the same requests; checking first leaves their bodies unread.
        const refused = refuseContentType(req.method, contentType);
        if (refused) {
          res.status(refused.status).json(refused.body);
          return;
        }
        if (!(await parse(jsonParser, req, res))) return;
        const user = await this.opts.getUser(req);
        const result = await this.opts.trustSafety.http.handle({
          method: req.method,
          path,
          query: req.query,
          body: req.body,
          user: user ? { id: String(user.id) } : null,
          contentType,
        });
        res.status(result.status).json(result.body);
      } catch (e) {
        logger.error(e);
        res.status(500).json({ error: 'Something went wrong' });
      }
    }

    /** The Web Components bundle: `elements.js` and its imports. */
    @Get(`${route}/ui/*path`)
    async ui(@Req() req: Request, @Res() res: Response) {
      const name = below(req, `${base}/ui`, req.params.path);
      if (name === null) throw new NotFoundException();
      const headers: Record<string, string> = {};
      const etag = req.get('if-none-match');
      if (etag !== undefined) headers['if-none-match'] = etag;
      const answer = ui(new globalThis.Request(`http://x/ui${name}`, { method: req.method, headers }))!;
      res.status(answer.status);
      answer.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(Buffer.from(await answer.arrayBuffer()));
    }
  }
  return TskitController;
}

/**
 * tskit's routes, on Nest's Express platform:
 *   POST {basePath}/webhook        every Coop callback (raw body, at most 1 MB, signature verified)
 *   {basePath}/api/*               JSON API for the UI components (`ts.http`): JSON bodies, at most
 *                                  64 kB, and a 415 for any method but GET and HEAD not typed JSON
 *   GET  {basePath}/ui/elements.js the Web Components bundle
 * The routes read their own bodies: create the app with `bodyParser: false` and add your parsers
 * to your routes, or keep Nest's parsers and pass `rawBody: true` (they then read JSON first, at
 * their own limit). Paths match case-sensitively; a body the parsers refuse answers `{ error }`
 * JSON with its status, as `createFetchHandler`. Global, so `RequireActiveGuard` works in any module.
 */
@Module({})
export class TskitModule {
  static forRoot(options: TskitModuleOptions): DynamicModule {
    const { basePath, ...opts } = options;
    return {
      module: TskitModule,
      global: true,
      controllers: [tskitController(basePath)],
      providers: [{ provide: TSKIT_OPTIONS, useValue: opts }],
      exports: [TSKIT_OPTIONS],
    };
  }

  static forRootAsync(options: TskitModuleAsyncOptions): DynamicModule {
    return {
      module: TskitModule,
      global: true,
      imports: options.imports ?? [],
      controllers: [tskitController(options.basePath)],
      providers: [{ provide: TSKIT_OPTIONS, inject: options.inject ?? [], useFactory: options.useFactory }],
      exports: [TSKIT_OPTIONS],
    };
  }
}

/** Thrown by `RequireActiveGuard` for a suspended user: a 403, for your exception filters to render. */
export class AccountSuspendedException extends ForbiddenException {
  constructor() {
    super('Your account is suspended.');
  }
}

/** Lets suspended users through `RequireActiveGuard` (e.g. account and appeal routes, with the guard app-wide). */
export const AllowSuspended = () => SetMetadata(ALLOW_SUSPENDED, true);

/**
 * Blocks suspended users (`ts.isActive`), as `requireActive` in `@tskit/express`: per route with
 * `@UseGuards(RequireActiveGuard)`, or app-wide (`APP_GUARD`) with `@AllowSuspended()` on the routes
 * suspended users keep. Requests without a user (`getUser`) pass.
 */
@Injectable()
export class RequireActiveGuard implements CanActivate {
  constructor(
    @Inject(TSKIT_OPTIONS) private readonly opts: TskitOptions,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(ALLOW_SUSPENDED, [context.getHandler(), context.getClass()])) return true;
    const user = await this.opts.getUser(context.switchToHttp().getRequest<Request>());
    const ts = this.opts.trustSafety;
    if (!user || (await ts.isActive(ts.ref(ts.userEntity, String(user.id))))) return true;
    throw new AccountSuspendedException();
  }
}
