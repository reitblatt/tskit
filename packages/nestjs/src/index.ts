import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

import {
  All,
  type CallHandler,
  type CanActivate,
  Controller,
  type DynamicModule,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  type InjectionToken,
  Module,
  type ModuleMetadata,
  type NestInterceptor,
  NotFoundException,
  type OptionalFactoryDependency,
  Req,
  Res,
  SetMetadata,
  type Type,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type AnyTrustSafety, createFetchHandler, type FetchHandler, normalizeBasePath } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';
import type { Request, Response } from 'express';

export type GetUser = (req: Request) => { id: string } | null | undefined | Promise<{ id: string } | null | undefined>;

export interface TskitOptions {
  /** The instance from `createTrustSafety`. */
  trustSafety: AnyTrustSafety;
  /**
   * Your auth: who is making this request. Every `{basePath}/api` route, `RequireActiveInterceptor`
   * and `RequireActiveGuard` use it.
   */
  getUser: GetUser;
}

/** What shapes tskit's controller: its routes are declared before `forRootAsync`'s `useFactory` runs. */
interface ControllerOptions {
  /**
   * Mount point, below Nest's global prefix if the app sets one. Default `/tskit`. Normalized as
   * `createFetchHandler` does: a leading slash is added and trailing ones dropped; a value no
   * request path can match throws here.
   */
  basePath?: string;
  /**
   * Class decorators for tskit's controller, so the app's global guards and interceptors can tell
   * it apart (`@Public()`, `@SkipThrottle()`). Coop calls the webhook without a session, and the
   * API authorizes through `getUser`.
   */
  decorators?: ClassDecorator[];
}

export interface TskitModuleOptions extends TskitOptions, ControllerOptions {}

export interface TskitModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'>, ControllerOptions {
  inject?: (InjectionToken | OptionalFactoryDependency)[];
  useFactory: (...args: any[]) => TskitOptions | Promise<TskitOptions>;
}

const TSKIT_OPTIONS = Symbol('TskitOptions');
const ALLOW_SUSPENDED = 'tskit:allowSuspended';

/**
 * Lets suspended users through `RequireActiveInterceptor` and `RequireActiveGuard` (account and
 * appeal routes). On a controller it covers every handler; `@AllowSuspended(false)` on a handler
 * takes that back for the handler.
 */
export const AllowSuspended = (allow = true) => SetMetadata(ALLOW_SUSPENDED, allow);

type RawRequest = Request & { rawBody?: unknown };

interface BodyState {
  /** Something read `req` before the handler did, and kept no exact copy of the bytes. */
  alreadyRead: boolean;
  /** The handler started reading `req`. */
  started: boolean;
}

/** The request says it has a body: chunked, or a nonzero length. */
const declaresBody = (req: IncomingMessage) => req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;

/**
 * `req`'s body as a stream that reads nothing until its first read, with backpressure
 * (`Readable.toWeb`). When Nest's body parsers read it first, it is `req.rawBody` (Nest's
 * `rawBody: true`) if that holds the bytes as sent: not for a `Content-Encoding` the parsers
 * undid. Otherwise the stream fails and `state.alreadyRead` is set.
 */
function lazyBody(req: RawRequest, state: BodyState): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!reader) {
          if (req.readableDidRead || (req.readableEnded && declaresBody(req))) {
            const encoding = req.headers['content-encoding'];
            if (Buffer.isBuffer(req.rawBody) && (!encoding || encoding.toLowerCase() === 'identity')) {
              if (req.rawBody.byteLength) controller.enqueue(new Uint8Array(req.rawBody));
              controller.close();
              return;
            }
            state.alreadyRead = true;
            throw new Error('request body already read');
          }
          state.started = true;
          reader = (Readable.toWeb(req) as ReadableStream<Uint8Array>).getReader();
        }
        const r = await reader.read();
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/** `req.headers` as Fetch `Headers`; HTTP/2's pseudo-headers (`:path`) aren't headers to Fetch. */
function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith(':')) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

/**
 * The request as a Fetch `Request` for `path` (its URL path below Nest's global prefix). The origin
 * is a fixed placeholder: core reads only the path and query, so nothing trusts `Host`.
 */
function toRequest(req: RawRequest, path: string, method: string, state: BodyState = { alreadyRead: false, started: false }): globalThis.Request {
  const q = req.originalUrl.indexOf('?');
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new globalThis.Request(`http://localhost${path}${q < 0 ? '' : req.originalUrl.slice(q)}`, {
    method,
    headers: headersOf(req),
    body: hasBody ? lazyBody(req, state) : null,
    duplex: 'half',
  } as RequestInit);
}

/** Writes a Fetch `Response` to Express's `res`: status, headers (every `Set-Cookie`) and body. */
async function respond(res: Response, response: globalThis.Response): Promise<void> {
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : undefined;
  res.status(response.status);
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader('set-cookie', cookies);
  res.end(body);
}

/** Methods `new Request()` refuses (Fetch's forbidden methods). */
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

/** `base` as an Express route pattern: route syntax is escaped, so it matches as plain text. */
const routeOf = (base: string) => base.replace(/[{}()[\]+?!:*\\]/g, '\\$&');

function tskitController({ basePath, decorators = [] }: ControllerOptions): Type {
  const base = normalizeBasePath(basePath);
  const route = routeOf(base);
  // The segments each route matches below the global prefix: the base's, then `webhook`, `api` or `ui`.
  const routeSegments = base.split('/').length;

  /**
   * The request's URL path below Nest's global prefix (whatever precedes the route's own
   * segments), as sent: createFetchHandler and createUiServer match it case-sensitively, where
   * Express routes match case-insensitively.
   */
  const pathOf = (req: Request) => {
    const wildcard = req.params.path;
    const n = Array.isArray(wildcard) ? wildcard.length : 0;
    // Without a wildcard Express allows one trailing slash; with one, the wildcard holds it.
    // (Every route has one, but it is empty for `{base}/api`.)
    const parts = (n ? req.path : req.path.replace(/\/$/, '')).split('/');
    return req.path.slice(parts.slice(0, parts.length - n - routeSegments).join('/').length);
  };

  // Version-neutral: URI versioning doesn't move tskit's routes. Open to suspended users: ts.http
  // authorizes its own routes, and suspended users must still reach their appeals.
  @Controller({ version: VERSION_NEUTRAL })
  @AllowSuspended()
  class TskitController {
    private readonly handler: FetchHandler<Request>;
    private readonly ui = createUiServer({ basePath: base });

    constructor(@Inject(TSKIT_OPTIONS) opts: TskitOptions) {
      this.handler = createFetchHandler<Request>(opts.trustSafety, { basePath: base, getUser: (_request, req) => opts.getUser(req) });
    }

    /**
     * Converts only: which requests are tskit's, limits, 405s, trailing slashes, the 415 rule and
     * errors are core's. Express decodes the wildcard first, so a malformed percent-escape below
     * a route (`/api/%E0`) is Express's 400, in Nest's error format, rather than core's 404.
     */
    @All([`${route}/webhook{/*path}`, `${route}/api{/*path}`, `${route}/ui{/*path}`])
    async handle(@Req() req: RawRequest, @Res() res: Response) {
      const path = pathOf(req);
      const method = req.method.toUpperCase();
      // The path alone says whether it is the bundle's.
      const isUi = this.ui(path) !== null;

      if (FORBIDDEN_METHODS.has(method)) {
        // A Request can't carry these: ask with a bare OPTIONS (no body, no headers, so it never
        // reaches getUser) whether the path is tskit's.
        const probe = isUi ? null : await this.handler(new globalThis.Request(`http://localhost${path}`, { method: 'OPTIONS' }), req);
        if (!isUi && !probe) throw new NotFoundException();
        res
          .status(405)
          .set('allow', isUi ? 'GET, HEAD' : (probe!.headers.get('allow') ?? 'GET, HEAD, POST'))
          .json({ error: 'Method not allowed' });
        return;
      }
      // HEAD is asked as a GET, so the response carries the real Content-Length; Node drops the body.
      if (isUi) return respond(res, this.ui(toRequest(req, path, method === 'HEAD' ? 'GET' : method))!);

      const state: BodyState = { alreadyRead: false, started: false };
      const response = await this.handler(toRequest(req, path, method, state), req);
      if (state.alreadyRead) {
        res.status(500).json({
          error: `something read the body before tskit's route: keep body parsers off ${base || '/'} (Nest's \`bodyParser: false\`, or \`rawBody: true\`)`,
        });
        return;
      }
      // A body the handler stopped reading partway (past a limit) stays paused in the stream
      // Readable.toWeb holds, so Node can't discard it to reuse the connection: close it instead.
      if (state.started && !req.readableEnded && req.httpVersionMajor < 2) res.setHeader('connection', 'close');
      if (!response) throw new NotFoundException();
      return respond(res, response);
    }
  }
  for (const decorate of decorators) decorate(TskitController);
  return TskitController;
}

/**
 * tskit's routes on Nest's Express platform, through `createFetchHandler` and `createUiServer`:
 *   POST {basePath}/webhook        every Coop callback (exact raw bytes, at most 1 MB)
 *   {basePath}/api/*               JSON API for the UI components (`ts.http`), JSON bodies at most 64 kB
 *   GET  {basePath}/ui/elements.js the Web Components bundle
 * They read their own bodies: create the app with `bodyParser: false`. With Nest's parsers on and
 * `rawBody: true` they read Nest's copy of the bytes (not of compressed bodies), and Nest's limits
 * apply first: its JSON parser refuses bodies past 100 kB unless the app raises it. Other paths
 * under them (another case, say) are Nest's 404. Global, so `RequireActiveInterceptor` and
 * `RequireActiveGuard` work in any module.
 */
@Module({})
export class TskitModule {
  static forRoot(options: TskitModuleOptions): DynamicModule {
    const { basePath, decorators, ...opts } = options;
    return {
      module: TskitModule,
      global: true,
      controllers: [tskitController({ basePath, decorators })],
      providers: [{ provide: TSKIT_OPTIONS, useValue: opts }],
      exports: [TSKIT_OPTIONS],
    };
  }

  static forRootAsync(options: TskitModuleAsyncOptions): DynamicModule {
    return {
      module: TskitModule,
      global: true,
      imports: options.imports ?? [],
      controllers: [tskitController(options)],
      providers: [{ provide: TSKIT_OPTIONS, inject: options.inject ?? [], useFactory: options.useFactory }],
      exports: [TSKIT_OPTIONS],
    };
  }
}

/** Thrown by `RequireActiveInterceptor` and `RequireActiveGuard` for a suspended user: a 403, for your exception filters to render. */
export class AccountSuspendedException extends ForbiddenException {
  constructor() {
    super('Your account is suspended.');
  }
}

/**
 * The request behind `context`: HTTP's, or GraphQL's (`context.getArgs()[2].req`, where Nest's
 * GraphQL module puts the request); `undefined` for other contexts (microservices, WebSockets).
 */
function requestOf(context: ExecutionContext): Request | undefined {
  const type = context.getType<string>();
  if (type === 'http') return context.switchToHttp().getRequest<Request>();
  if (type === 'graphql') return (context.getArgs()[2] as { req?: Request } | undefined)?.req;
  return undefined;
}

/** Throws `AccountSuspendedException` for a suspended user, unless the route is `@AllowSuspended()`. */
async function checkActive(opts: TskitOptions, reflector: Reflector, context: ExecutionContext): Promise<void> {
  if (reflector.getAllAndOverride<boolean>(ALLOW_SUSPENDED, [context.getHandler(), context.getClass()])) return;
  const req = requestOf(context);
  if (!req) return;
  const user = await opts.getUser(req);
  const ts = opts.trustSafety;
  if (user && !(await ts.isActive(ts.ref(ts.userEntity, String(user.id))))) throw new AccountSuspendedException();
}

/**
 * Blocks suspended users (`ts.isActive`) app-wide: `{ provide: APP_INTERCEPTOR, useClass:
 * RequireActiveInterceptor }`. Interceptors run after every guard, so it sees a user an auth guard
 * signed in. Mark the routes suspended users keep with `@AllowSuspended()` (tskit's own are).
 * Requests without a user (`getUser`) pass. It covers HTTP and GraphQL (Nest's GraphQL module);
 * microservice and WebSocket handlers pass unchecked.
 */
@Injectable()
export class RequireActiveInterceptor implements NestInterceptor {
  constructor(
    @Inject(TSKIT_OPTIONS) private readonly opts: TskitOptions,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<ReturnType<CallHandler['handle']>> {
    await checkActive(this.opts, this.reflector, context);
    return next.handle();
  }
}

/**
 * Blocks suspended users per route, as `requireActive` in `@tskit/express`: list it after any guard
 * that signs the user in (`@UseGuards(AuthGuard, RequireActiveGuard)`), since it sees only what
 * `getUser` sees when it runs. App-wide, use `RequireActiveInterceptor`: a global guard runs before
 * the controllers' own guards. Requests without a user pass; it covers HTTP and GraphQL, as the
 * interceptor does, and respects `@AllowSuspended()`.
 */
@Injectable()
export class RequireActiveGuard implements CanActivate {
  constructor(
    @Inject(TSKIT_OPTIONS) private readonly opts: TskitOptions,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await checkActive(this.opts, this.reflector, context);
    return true;
  }
}
