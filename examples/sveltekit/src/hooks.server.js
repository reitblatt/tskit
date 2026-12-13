import { building } from '$app/environment';
import { sequence } from '@sveltejs/kit/hooks';
import { tskitHandle } from '@tskit/sveltekit';

import { start, stop, ts } from '#lib/server/app.js';
import { sessionUser } from '#lib/server/session.js';

/** Runs once before the server takes requests (adapter-node awaits it before listening). */
export async function init() {
  if (building) return;
  await start();
  // adapter-node emits this on SIGTERM/SIGINT once the server has stopped accepting requests.
  process.once('sveltekit:shutdown', () => {
    stop().catch((e) => console.error('[shutdown]', e));
  });
}

async function session({ event, resolve }) {
  event.locals.user = await sessionUser(event.cookies);
  return resolve(event);
}

// /tskit: Coop's webhook (the raw body: SvelteKit parses none), the JSON API of the @tskit/ui
// elements as the session user, and their script bundle. `init` creates `ts`, hence the getter.
export const handle = sequence(session, tskitHandle(() => ts, { getUser: (event) => event.locals.user }));

export function handleError({ error, status, message }) {
  if (status >= 500) console.error(error);
  return { message };
}
