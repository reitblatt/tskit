import type { H3Event } from 'h3';

/** The raw request body, or a 413 when it is larger than `limit` bytes. */
export async function readLimitedBody(event: H3Event, limit: number): Promise<Uint8Array | undefined> {
  if (Number(getHeader(event, 'content-length') ?? 0) > limit) throw createError({ statusCode: 413, statusMessage: 'Payload too large' });
  const raw = await readRawBody(event, false);
  if (raw && raw.length > limit) throw createError({ statusCode: 413, statusMessage: 'Payload too large' });
  return raw;
}
