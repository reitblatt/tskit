import { newId, now, validSignup } from '@tskit-examples/shared/app';
import { eq } from 'drizzle-orm';
import { data, redirect } from 'react-router';

import { users } from '../../database/schema';
import { field, readForm, services } from '../.server/http';
import { hashPassword } from '../.server/passwords';
import { syncToCoop } from '../.server/trust-safety';
import { AuthForm } from '../components/auth-form';
import type { Route } from './+types/signup';

export const meta = () => [{ title: 'Sign up · tskit example' }];

export async function action({ request, context }: Route.ActionArgs) {
  const { db, ts, sessions } = services(context);
  const form = await readForm(request);
  const username = field(form, 'username');
  const password = String(form.get('password') ?? '');
  if (!validSignup(username, password)) return data({ error: 'Invalid username or password' }, { status: 400 });
  if (await db.query.users.findFirst({ where: eq(users.username, username) })) return data({ error: 'Username taken' }, { status: 409 });
  const user = { id: newId('u'), username, passwordHash: hashPassword(password), bio: field(form, 'bio').slice(0, 200), createdAt: now() };
  await db.transaction(async (tx) => {
    await tx.insert(users).values(user);
    await syncToCoop(ts, tx, ts.ref('user', user.id));
  });
  const session = await sessions.getSession();
  session.set('userId', user.id);
  return redirect('/', { headers: { 'set-cookie': await sessions.commitSession(session) } });
}

export default function Signup({ actionData }: Route.ComponentProps) {
  return <AuthForm mode="signup" error={actionData?.error} />;
}
