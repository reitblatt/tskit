/** The request body, or null once it exceeds `limit` bytes. */
export async function readBody(req: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(req.headers.get('content-length') ?? 0) > limit) return null;
  if (!req.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Not `for await`: leaving that loop cancels the stream, which can destroy the socket before the
  // response is sent. Releasing the reader leaves the rest unread instead.
  const reader = req.body.getReader();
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

export const seeOther = (location: string) => new Response(null, { status: 303, headers: { location } });
