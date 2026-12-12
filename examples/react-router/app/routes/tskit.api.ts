// /tskit/api/*: the JSON API of the @tskit/ui elements (`ts.http.handle`), as the signed-in user.
import { currentUser, readBody, services } from '../.server/http';
import type { Route } from './+types/tskit.api';

const BASE = '/tskit/api';

async function handle({ request, context }: Route.LoaderArgs | Route.ActionArgs) {
  const raw = await readBody(request, 64 * 1024);
  if (!raw) return Response.json({ error: 'Payload too large' }, { status: 413 });
  let body: unknown;
  if (raw.byteLength && request.headers.get('content-type')?.startsWith('application/json')) {
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
  }
  const url = new URL(request.url);
  const user = currentUser(context);
  // The undecoded path: tskit decodes refs in it (`/status/post%3Ap1`) itself.
  const result = await services(context).ts.http.handle({
    method: request.method,
    path: url.pathname.slice(BASE.length) || '/',
    query: Object.fromEntries(url.searchParams),
    body,
    user: user && { id: user.id },
    contentType: request.headers.get('content-type'),
  });
  return Response.json(result.body ?? null, { status: result.status });
}

export { handle as action, handle as loader };
