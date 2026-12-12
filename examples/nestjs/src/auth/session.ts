import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import { createParamDecorator, type ExecutionContext, Injectable, type NestMiddleware } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { NextFunction, Request, Response } from 'express';
import type { DataSource } from 'typeorm';

import { User } from '../entities/user.entity.js';
import { env } from '../env.js';

// Sessions: the user id, signed, in an HttpOnly cookie.
declare module 'express' {
  interface Request {
    user?: User;
  }
}

const sign = (v: string) => `${v}.${createHmac('sha256', env.sessionSecret).update(v).digest('base64url')}`;
const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

// Secure when the app is served over https (APP_URL); plain http on a dev box.
const secure = env.appUrl.startsWith('https:') ? '; Secure' : '';
export const startSession = (res: Response, userId: string) =>
  res.set('set-cookie', `sid=${encodeURIComponent(sign(userId))}; Path=/; HttpOnly; SameSite=Lax${secure}`);
export const endSession = (res: Response) => res.set('set-cookie', `sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);

export const hashPassword = (pw: string, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
export const checkPassword = (pw: string, stored: string) => safeEqual(hashPassword(pw, stored.split(':')[0]), stored);

/** Sets `req.user` from the session cookie. */
@Injectable()
export class SessionMiddleware implements NestMiddleware {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async use(req: Request, _res: Response, next: NextFunction) {
    const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith('sid='))?.slice(4);
    if (raw) {
      const v = decodeURIComponent(raw);
      const id = v.slice(0, v.lastIndexOf('.'));
      if (safeEqual(sign(id), v)) req.user = (await this.dataSource.manager.findOneBy(User, { id })) ?? undefined;
    }
    next();
  }
}

/** The signed-in user, or undefined. */
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<Request>().user);
