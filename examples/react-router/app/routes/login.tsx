import { eq } from 'drizzle-orm';
import { data, redirect } from 'react-router';

import { users } from '../../database/schema';
import { field, readForm, services } from '../.server/http';
import { checkPassword } from '../.server/passwords';
import { AuthForm } from '../components/auth-form';
import type { Route } from './+types/login';

export const meta = () => [{ title: 'Log in · tskit example' }];

export async function action({ request, context }: Route.ActionArgs) {
  const { db, sessions } = services(context);
  const form = await readForm(request);
  const user = await db.query.users.findFirst({ where: eq(users.username, field(form, 'username')) });
  if (!user || !checkPassword(String(form.get('password') ?? ''), user.passwordHash)) return data({ error: 'Wrong username or password' }, { status: 401 });
  const session = await sessions.getSession();
  session.set('userId', user.id);
  return redirect('/', { headers: { 'set-cookie': await sessions.commitSession(session) } });
}

export default function Login({ actionData }: Route.ComponentProps) {
  return <AuthForm mode="login" error={actionData?.error} />;
}
