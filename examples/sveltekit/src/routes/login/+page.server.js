import { fail, redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';

import { db } from '#lib/server/db/index.js';
import { users } from '#lib/server/db/schema.js';
import { checkPassword, startSession } from '#lib/server/session.js';

export const actions = {
  default: async ({ request, cookies, url }) => {
    const form = await request.formData();
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.username, String(form.get('username') ?? '')));
    if (!user || !checkPassword(String(form.get('password') ?? ''), user.passwordHash)) return fail(401, { error: 'Wrong username or password' });
    startSession(cookies, url, user.id);
    redirect(303, '/');
  },
};
