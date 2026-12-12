// The JSON API of the @tskit/ui elements (reports, notifications, appeals).
const BASE = '/tskit/api';

export default defineEventHandler(async (event) => {
  const ts = await useTrustSafety();
  let body: unknown;
  const raw = event.method === 'GET' || event.method === 'HEAD' ? undefined : await readLimitedBody(event, 64 * 1024);
  if (raw?.length && getHeader(event, 'content-type')?.startsWith('application/json')) {
    try {
      body = JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch {
      throw createError({ statusCode: 400, statusMessage: 'Invalid JSON' });
    }
  }
  const user = await currentUser(event);
  // The undecoded path: tskit decodes refs in it (`/status/post%3Ap1`) itself.
  const path = event.path.split('?')[0].slice(BASE.length) || '/';
  const result = await ts.http.handle({
    method: event.method,
    path,
    query: getQuery(event),
    body,
    user: user && { id: user.id },
    contentType: getHeader(event, 'content-type'),
  });
  setResponseStatus(event, result.status);
  return result.body;
});
