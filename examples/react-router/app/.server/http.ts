// Request helpers for loaders and actions.
import { data, redirect, type RouterContextProvider } from 'react-router';

import { accountContext, servicesContext, userContext } from '../context';

export const services = (context: Readonly<RouterContextProvider>) => context.get(servicesContext);
export const currentUser = (context: Readonly<RouterContextProvider>) => context.get(userContext);
export const account = (context: Readonly<RouterContextProvider>) => context.get(accountContext)();

/** The signed-in user; without a session, a redirect to /login. */
export function requireUser(context: Readonly<RouterContextProvider>) {
  const user = currentUser(context);
  if (!user) throw redirect('/login');
  return user;
}

/** The signed-in user if their account is active (`ts.isActive`); suspended, a 403. */
export async function requireActive(context: Readonly<RouterContextProvider>) {
  const user = requireUser(context);
  const { ts } = services(context);
  if (!(await ts.isActive(ts.ref('user', user.id)))) throw data({ message: 'Your account is suspended.' }, { status: 403 });
  return user;
}

/** A redirect carrying a flash message (`?flash=`), shown by the layout. */
export const back = (path: string, flash?: string) => redirect(flash ? `${path}${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : path);

export const notFound = (message = 'Not found.') => data({ message }, { status: 404 });

/** The body's bytes, or null past `limit` (counted while streaming, so chunked bodies are bounded too). */
export async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get('content-length') ?? 0) > limit) return null;
  if (!request.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Not `for await`: leaving that loop cancels the stream, which destroys the socket before the 413
  // is sent. Releasing the reader leaves the rest unread instead.
  const reader = request.body.getReader();
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      size += r.value.byteLength;
      if (size > limit) return null;
      chunks.push(r.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** A form body (urlencoded), at most `limit` bytes: else a 413. */
export async function readForm(request: Request, limit = 64 * 1024) {
  const raw = await readBody(request, limit);
  if (!raw) throw data({ message: 'Request body too large.' }, { status: 413 });
  return new Response(raw, { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData().catch(() => {
    throw data({ message: 'Malformed form body.' }, { status: 400 });
  });
}

/** A string form field, trimmed ('' when missing). */
export const field = (form: FormData, name: string) => {
  const v = form.get(name);
  return typeof v === 'string' ? v.trim() : '';
};
