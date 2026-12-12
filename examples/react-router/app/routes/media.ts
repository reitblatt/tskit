import { eq } from 'drizzle-orm';

import { posts } from '../../database/schema';
import { services } from '../.server/http';
import type { Route } from './+types/media';

// Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire.
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const { db, signer, media } = services(context);
  const id = signer.verifyRequest(params.file, Object.fromEntries(new URL(request.url).searchParams));
  if (!id) return new Response(null, { status: 403 });
  const p = await db.query.posts.findFirst({ where: eq(posts.id, id) });
  if (!p?.imageFile) return new Response(null, { status: 404 });
  return new Response(media.read(p.imageFile), { headers: { 'content-type': p.imageMime!, 'cache-control': 'private, no-store' } });
}
