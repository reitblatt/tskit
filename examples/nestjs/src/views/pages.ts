import {
  type ArgumentsHost,
  Catch,
  type CallHandler,
  type ExceptionFilter,
  type ExecutionContext,
  HttpException,
  Inject,
  Injectable,
  Logger,
  type NestInterceptor,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import type { AccountView } from '@tskit/core';
import { AccountSuspendedException } from '@tskit/nestjs';
import type { Request, Response } from 'express';
import { from, mergeMap } from 'rxjs';

import { LoginRequiredException } from '../auth/guards.js';
import { TRUST_SAFETY, type TrustSafety } from '../trust-safety/trust-safety.token.js';
import { layout } from './views.js';

/** What a page handler returns: the title and the body inside the layout. */
export class Page {
  constructor(
    readonly title: string,
    readonly body: string,
  ) {}
}
export const page = (title: string, body: string) => new Page(title, body);

/** A page with an error status (a form error, a missing post). */
export class PageException extends HttpException {
  constructor(
    status: number,
    readonly title: string,
    readonly body: string,
  ) {
    super(title, status);
  }
}

/** For `@Redirect()` handlers: `path` with an optional flash message, shown by the layout. */
export const redirectTo = (path: string, flash?: string) => ({
  url: flash ? `${path}${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : path,
});

/** Renders pages in the layout: the signed-in user, their unread count and suspension, the flash. */
@Injectable()
export class PageRenderer {
  private readonly accounts = new WeakMap<Request, Promise<AccountView | null>>();

  constructor(@Inject(TRUST_SAFETY) private readonly ts: TrustSafety) {}

  /**
   * The signed-in user's account state, read once per request: the page body (the post form) and
   * the layout (the suspension banner) must agree even when a decision lands mid-request.
   */
  me(req: Request): Promise<AccountView | null> {
    let me = this.accounts.get(req);
    if (!me) {
      me = req.user ? this.ts.me(this.ts.ref('user', req.user.id)) : Promise.resolve(null);
      this.accounts.set(req, me);
    }
    return me;
  }

  async render(req: Request, { title, body }: Page) {
    const me = await this.me(req);
    const flash = typeof req.query.flash === 'string' ? req.query.flash : undefined;
    return layout({ title, user: req.user, me, flash, body });
  }
}

/** Turns a handler's `Page` into the HTML response. */
@Injectable()
export class PageInterceptor implements NestInterceptor {
  constructor(private readonly renderer: PageRenderer) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      mergeMap((result) => {
        if (!(result instanceof Page)) return [result];
        res.type('html');
        return from(this.renderer.render(req, result));
      }),
    );
  }
}

/** Errors as pages: 404, the suspended page, login redirects; anything unexpected is a 500. */
@Catch()
export class PageExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('App');

  constructor(private readonly renderer: PageRenderer) {}

  async catch(e: unknown, host: ArgumentsHost) {
    const req = host.switchToHttp().getRequest<Request>();
    const res = host.switchToHttp().getResponse<Response>();
    const send = async (status: number, title: string, body: string) => res.status(status).type('html').send(await this.renderer.render(req, page(title, body)));
    if (e instanceof LoginRequiredException) return res.redirect('/login');
    // Multer's limit on POST /posts.
    if (e instanceof PayloadTooLargeException) return res.redirect(redirectTo('/', 'Images must be under 10 MB').url);
    if (e instanceof PageException) return send(e.getStatus(), e.title, e.body);
    if (e instanceof NotFoundException) return send(404, 'Not found', '<p>Not found.</p>');
    if (e instanceof AccountSuspendedException) return send(403, 'Suspended', '<p>Your account is suspended.</p>');
    if (e instanceof HttpException) return res.status(e.getStatus()).type('text').send(e.message);
    this.logger.error(e);
    res.status(500).type('text').send('Internal error');
  }
}
