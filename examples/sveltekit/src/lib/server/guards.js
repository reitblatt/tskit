// What signed-in routes share: the session user, the suspension gate, and redirects with a flash.
import { error, redirect } from '@sveltejs/kit';

import { ts, userRef } from './app.js';

/** The signed-in user; without a session, redirects to /login. */
export function requireUser(locals) {
  if (!locals.user) redirect(303, '/login');
  return locals.user;
}

export const isActive = async (user) => Boolean(user && (await ts.isActive(userRef(user.id))));

/** The signed-in, not suspended user: else /login, or 403. */
export async function requireActive(locals) {
  const user = requireUser(locals);
  if (!(await isActive(user))) error(403, 'Your account is suspended.');
  return user;
}

/** Redirects to `path` with a flash message (`?flash=`), shown by the layout. */
export function back(path, flash) {
  redirect(303, `${path}${flash ? `${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : ''}`);
}
