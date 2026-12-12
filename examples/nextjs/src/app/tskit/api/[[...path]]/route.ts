import { readBody } from '@/lib/body';
import { currentUser } from '@/lib/session';
import { tskit } from '@/lib/tskit';

const BASE = '/tskit/api';

/** The JSON API of the @tskit/ui elements (`ts.http.handle`), as the signed-in user. */
async function handle(req: Request) {
  const raw = await readBody(req, 64 * 1024);
  if (!raw) return Response.json({ error: 'Payload too large' }, { status: 413 });
  let body: unknown;
  if (raw.byteLength && req.headers.get('content-type')?.startsWith('application/json')) {
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
  }
  const url = new URL(req.url);
  const user = await currentUser();
  // The undecoded path: tskit decodes refs in it (`/status/post%3Ap1`) itself.
  const result = await (await tskit()).http.handle({
    method: req.method,
    path: url.pathname.slice(BASE.length) || '/',
    query: Object.fromEntries(url.searchParams),
    body,
    user: user && { id: user.id },
    contentType: req.headers.get('content-type'),
  });
  return Response.json(result.body ?? null, { status: result.status });
}

export { handle as DELETE, handle as GET, handle as PATCH, handle as POST, handle as PUT };
