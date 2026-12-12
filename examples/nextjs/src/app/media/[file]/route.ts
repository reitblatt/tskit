import { prisma } from '@/lib/db';
import { media, signer } from '@/lib/media';

/** Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire. */
export async function GET(req: Request, { params }: { params: Promise<{ file: string }> }) {
  const id = signer().verifyRequest((await params).file, Object.fromEntries(new URL(req.url).searchParams));
  if (!id) return new Response(null, { status: 403 });
  const p = await prisma.post.findUnique({ where: { id } });
  if (!p?.imageFile) return new Response(null, { status: 404 });
  return new Response(media.read(p.imageFile), { headers: { 'content-type': p.imageMime!, 'cache-control': 'private, no-store' } });
}
