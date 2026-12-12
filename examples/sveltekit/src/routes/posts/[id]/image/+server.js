import { error } from '@sveltejs/kit';

import { media } from '#lib/server/app.js';
import { getPost } from '#lib/server/posts.js';

/** Anyone sees a published post's image; its author sees it unless deleted. */
export async function GET({ params, locals }) {
  const post = await getPost(params.id);
  const canSee = post?.imageFile && (post.status === 'published' || (post.authorId === locals.user?.id && post.status !== 'deleted'));
  if (!canSee) error(404, 'Not found');
  return new Response(media.read(post.imageFile), { headers: { 'content-type': post.imageMime, 'cache-control': 'private, no-store' } });
}
