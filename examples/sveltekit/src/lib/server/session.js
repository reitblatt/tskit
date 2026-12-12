// Sessions: a signed user id in the `sid` cookie. Passwords: scrypt.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import { eq } from 'drizzle-orm';

import { db } from './db/index.js';
import { users } from './db/schema.js';
import { secrets } from './app.js';

const sign = (v) => `${v}.${createHmac('sha256', secrets.session).update(v).digest('base64url')}`;
const safeEqual = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The signed-in user's row, or undefined. */
export async function sessionUser(cookies) {
  const v = cookies.get('sid');
  if (!v) return undefined;
  const id = v.slice(0, v.lastIndexOf('.'));
  if (!safeEqual(sign(id), v)) return undefined;
  return (await db.select().from(users).where(eq(users.id, id)).limit(1))[0];
}

/** `secure` only on https: the app runs on plain http in development and under the E2E suite. */
export const startSession = (cookies, url, userId) => cookies.set('sid', sign(userId), { path: '/', httpOnly: true, sameSite: 'lax', secure: url.protocol === 'https:' });
export const endSession = (cookies) => cookies.delete('sid', { path: '/' });

export const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
export const checkPassword = (pw, stored) => safeEqual(hashPassword(pw, stored.split(':')[0]), stored);
