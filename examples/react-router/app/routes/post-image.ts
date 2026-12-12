import { currentUser, services } from '../.server/http';
import { getPost } from '../.server/queries';
import type { Route } from './+types/post-image';

/** The image of a published post, or of the viewer's own post unless deleted. */
export async function loader({ params, context }: Route.LoaderArgs) {
  const { db, media } = services(context);
  const post = await getPost(db, params.id);
  const canSee = post?.imageFile && (post.status === 'published' || (post.authorId === currentUser(context)?.id && post.status !== 'deleted'));
  if (!canSee) return new Response(null, { status: 404 });
  return new Response(media.read(post.imageFile!), { headers: { 'content-type': post.imageMime!, 'cache-control': 'private, no-store' } });
}
