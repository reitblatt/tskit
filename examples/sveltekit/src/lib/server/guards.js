// What signed-in routes share: the session user, the suspension gate, and redirects with a flash.
import { redirect } from '@sveltejs/kit';
import { requireActive as requireActiveUser } from '@tskit/sveltekit';

import { ts } from './app.js';

/** The signed-in user; without a session, redirects to /login. */
export function requireUser(locals) {
  if (!locals.user) redirect(303, '/login');
  return locals.user;
}

/** The signed-in, not suspended user: else /login, or 403. */
export const requireActive = (locals) => requireActiveUser(ts, requireUser(locals));

/** Redirects to `path` with a flash message (`?flash=`), shown by the layout. */
export function back(path, flash) {
  redirect(303, `${path}${flash ? `${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : ''}`);
}
