import { prisma } from '@/lib/db';
import { media } from '@/lib/media';
import { currentUser } from '@/lib/session';

/** The image: anyone if published; its author unless deleted. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const post = await prisma.post.findUnique({ where: { id: (await params).id } });
  const canSee = post?.imageFile && (post.status === 'published' || (post.status !== 'deleted' && post.authorId === (await currentUser())?.id));
  if (!canSee) return new Response(null, { status: 404 });
  return new Response(media.read(post.imageFile!), { headers: { 'content-type': post.imageMime!, 'cache-control': 'private, no-store' } });
}
