import { ts, userRef } from '#lib/server/app.js';

// Server-rendered pages without client-side routing: the interactive parts are @tskit/ui's Web
// Components, and its HTML helpers are server-only (they import node:url).
export const csr = false;

export async function load({ locals, url }) {
  const user = locals.user && { id: locals.user.id, username: locals.user.username };
  return { user, me: user ? await ts.me(userRef(user.id)) : null, flash: url.searchParams.get('flash') };
}
