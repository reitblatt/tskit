import { building } from '$app/environment';
import { start, stop } from '#lib/server/app.js';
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

export async function handle({ event, resolve }) {
  event.locals.user = await sessionUser(event.cookies);
  return resolve(event);
}

export function handleError({ error, status, message }) {
  if (status >= 500) console.error(error);
  return { message };
}
