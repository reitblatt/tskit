// Sessions: h3's sealed cookie session holding the user id. Passwords: scrypt.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import type { H3Event } from 'h3';

import type { User } from '../generated/prisma/client';

const sessionConfig = () => ({
  name: 'sid',
  password: process.env.SESSION_SECRET ?? '',
  cookie: { httpOnly: true, sameSite: 'lax' as const, secure: APP_URL.startsWith('https:') },
});

/** The signed-in user, read once per request. */
export async function currentUser(event: H3Event): Promise<User | null> {
  if (event.context.user === undefined) {
    const { data } = await getSession<{ userId?: string }>(event, sessionConfig());
    event.context.user = data.userId ? await prisma.user.findUnique({ where: { id: data.userId } }) : null;
  }
  return event.context.user;
}

export const startSession = (event: H3Event, userId: string) => updateSession(event, sessionConfig(), { userId });
export const endSession = (event: H3Event) => clearSession(event, sessionConfig());

/** The signed-in user; a 401 for API calls without one. Form routes redirect instead (`signedIn`). */
export async function requireUser(event: H3Event): Promise<User> {
  const user = await currentUser(event);
  if (!user) throw createError({ statusCode: 401, statusMessage: 'Sign in first' });
  return user;
}

/** Posting, commenting and editing need an active (not suspended) account: 403 otherwise. */
export async function requireActive(event: H3Event, user: User) {
  const ts = await useTrustSafety();
  if (!(await ts.isActive(ts.ref('user', user.id)))) throw createError({ statusCode: 403, statusMessage: 'Your account is suspended.' });
}

export const hashPassword = (pw: string, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
export function checkPassword(pw: string, stored: string) {
  const a = Buffer.from(hashPassword(pw, stored.split(':')[0]));
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Redirects to `path` with a flash message for the layout. */
export const back = (event: H3Event, path: string, flash?: string) =>
  sendRedirect(event, flash ? `${path}${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : path, 302);
