import { eq } from 'drizzle-orm';

import { media, signer } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { posts } from '#lib/server/db/schema.js';

/** Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire. */
export async function GET({ params, url }) {
  const id = signer.verifyRequest(params.file, Object.fromEntries(url.searchParams));
  if (!id) return new Response(null, { status: 403 });
  const [p] = await db.select().from(posts).where(eq(posts.id, id));
  if (!p?.imageFile) return new Response(null, { status: 404 });
  return new Response(media.read(p.imageFile), { headers: { 'content-type': p.imageMime, 'cache-control': 'private, no-store' } });
}
