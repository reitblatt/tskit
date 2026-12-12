import type { H3Event } from 'h3';

/** Form posts (login, signup, comments, edits): Express's default `urlencoded` limit. */
export const FORM_LIMIT = 100 * 1024;

function tooLarge(event: H3Event) {
  // The rest of the body is never read: close the connection once the 413 is sent.
  setResponseHeader(event, 'connection', 'close');
  return createError({ statusCode: 413, statusMessage: 'Payload too large' });
}

/**
 * The raw request body, or a 413 as soon as it passes `limit` bytes. Counted while it streams in,
 * so a chunked body (no `content-length`) is never buffered past the limit either.
 */
export function readLimitedBody(event: H3Event, limit: number): Promise<Buffer> {
  const req = event.node.req;
  if (Number(req.headers['content-length'] ?? 0) > limit) return Promise.reject(tooLarge(event));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) return void chunks.push(chunk);
      req.off('data', onData).off('end', onEnd).pause();
      reject(tooLarge(event));
    };
    const onEnd = () => resolve(Buffer.concat(chunks));
    req.on('data', onData).on('end', onEnd).once('error', reject);
  });
}

/** A urlencoded or multipart form body of at most `limit` bytes (413 past it, 400 if it isn't a form). */
export async function readLimitedForm(event: H3Event, limit = FORM_LIMIT): Promise<FormData> {
  const body = await readLimitedBody(event, limit);
  try {
    return await new Response(new Uint8Array(body), { headers: { 'content-type': getHeader(event, 'content-type') ?? '' } }).formData();
  } catch {
    throw createError({ statusCode: 400, statusMessage: 'Expected a form' });
  }
}

/** A text field of a form: its first value, or `undefined` when it is missing or a file. */
export function formText(form: FormData, name: string): string | undefined {
  const value = form.get(name);
  return typeof value === 'string' ? value : undefined;
}
