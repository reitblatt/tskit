import { redirect } from 'react-router';

import { services } from '../.server/http';
import type { Route } from './+types/logout';

export async function action({ request, context }: Route.ActionArgs) {
  const { sessions } = services(context);
  const session = await sessions.getSession(request.headers.get('cookie'));
  return redirect('/', { headers: { 'set-cookie': await sessions.destroySession(session) } });
}
