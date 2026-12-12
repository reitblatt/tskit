import { type CanActivate, type ExecutionContext, ForbiddenException, HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';

import { TRUST_SAFETY, type TrustSafety } from '../trust-safety/trust-safety.provider.js';

/** Sends visitors without a session to /login (see PageExceptionFilter). */
export class LoginRequiredException extends HttpException {
  constructor() {
    super('Log in first', HttpStatus.UNAUTHORIZED);
  }
}

@Injectable()
export class SignedInGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    if (!context.switchToHttp().getRequest<Request>().user) throw new LoginRequiredException();
    return true;
  }
}

/** Signed in and not suspended: posting, commenting and editing. Suspended users get 403. */
@Injectable()
export class ActiveUserGuard implements CanActivate {
  constructor(@Inject(TRUST_SAFETY) private readonly ts: TrustSafety) {}

  async canActivate(context: ExecutionContext) {
    const { user } = context.switchToHttp().getRequest<Request>();
    if (!user) throw new LoginRequiredException();
    if (!(await this.ts.isActive(this.ts.ref('user', user.id)))) throw new ForbiddenException('Your account is suspended.');
    return true;
  }
}
