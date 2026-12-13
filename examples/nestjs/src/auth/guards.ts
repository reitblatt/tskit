import { type CanActivate, type ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Request } from 'express';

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
