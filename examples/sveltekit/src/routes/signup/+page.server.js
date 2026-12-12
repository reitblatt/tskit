import { newId, now, validSignup } from '@tskit-examples/shared/app';
import { fail, redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';

import { ts, userRef } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { users } from '#lib/server/db/schema.js';
import { hashPassword, startSession } from '#lib/server/session.js';
import { syncToCoop } from '#lib/server/trust-safety.js';

export const actions = {
  default: async ({ request, cookies, url }) => {
    const form = await request.formData();
    const username = String(form.get('username') ?? '');
    const password = String(form.get('password') ?? '');
    const bio = String(form.get('bio') ?? '');
    if (!validSignup(username, password)) return fail(400, { error: 'Invalid username or password' });
    if ((await db.select({ id: users.id }).from(users).where(eq(users.username, username))).length) return fail(409, { error: 'Username taken' });
    const user = { id: newId('u'), username, passwordHash: hashPassword(password), bio: bio.slice(0, 200), createdAt: now() };
    await db.transaction(async (tx) => {
      await tx.insert(users).values(user);
      await syncToCoop(ts, tx, userRef(user.id));
    });
    startSession(cookies, url, user.id);
    redirect(303, '/');
  },
};
