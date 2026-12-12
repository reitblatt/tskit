import { redirect } from '@sveltejs/kit';

import { endSession } from '#lib/server/session.js';

export function POST({ cookies }) {
  endSession(cookies);
  redirect(303, '/');
}
