// Sessions: a signed user id in an HttpOnly cookie.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import { cookies } from 'next/headers';
import { cache } from 'react';

import { prisma } from './db';
import { env } from './env';
import { tskit, userRef } from './tskit';

const COOKIE = 'sid';
const sign = (v: string) => `${v}.${createHmac('sha256', env().sessionSecret).update(v).digest('base64url')}`;
const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The signed-in user's row, or null; once per request. */
export const currentUser = cache(async () => {
  const v = (await cookies()).get(COOKIE)?.value;
  if (!v) return null;
  const id = v.slice(0, v.lastIndexOf('.'));
  if (!safeEqual(sign(id), v)) return null;
  return prisma.user.findUnique({ where: { id } });
});

export type User = NonNullable<Awaited<ReturnType<typeof currentUser>>>;

/** tskit's view of the signed-in user (suspension, unread notices), or null; once per request, so the page and the header agree. */
export const currentMe = cache(async () => {
  const user = await currentUser();
  return user ? (await tskit()).me(userRef(user.id)) : null;
});

export async function startSession(userId: string) {
  (await cookies()).set(COOKIE, sign(userId), { path: '/', httpOnly: true, sameSite: 'lax', secure: env().appUrl.startsWith('https:') });
}

export async function endSession() {
  (await cookies()).delete(COOKIE);
}

export const hashPassword = (pw: string, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
export const checkPassword = (pw: string, stored: string) => safeEqual(hashPassword(pw, stored.split(':')[0]), stored);
