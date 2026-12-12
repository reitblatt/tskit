import { json } from '@sveltejs/kit';

import { ts } from '#lib/server/app.js';

const BASE = '/tskit/api';
const MAX_BODY = 64 * 1024;

class BadRequest extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The JSON body, or undefined for other content types; at most MAX_BODY bytes. */
async function jsonBody(request) {
  if (!request.headers.get('content-type')?.startsWith('application/json') || !request.body) return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY) throw new BadRequest(413, 'Payload too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest(400, 'Invalid JSON');
  }
}

/** The JSON API of the @tskit/ui elements (`ts.http.handle`), every method. */
export async function fallback({ request, url, locals }) {
  let body;
  try {
    body = await jsonBody(request);
  } catch (e) {
    if (e instanceof BadRequest) return json({ error: e.message }, { status: e.status });
    throw e;
  }
  const result = await ts.http.handle({
    method: request.method,
    // The undecoded path: tskit decodes refs in it (`/status/post%3Ap1`) itself.
    path: url.pathname.slice(BASE.length) || '/',
    query: Object.fromEntries(url.searchParams),
    body,
    user: locals.user ? { id: locals.user.id } : null,
    contentType: request.headers.get('content-type'),
  });
  return json(result.body, { status: result.status });
}
