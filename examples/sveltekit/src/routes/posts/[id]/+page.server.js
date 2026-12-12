import { error } from '@sveltejs/kit';

import { commentsOf, getPost, postView, visible } from '#lib/server/posts.js';

export async function load({ params, locals, parent }) {
  const post = await getPost(params.id);
  if (!visible(post, locals.user)) error(404, { message: 'This post is not available.', notAvailable: true });
  const comments = await commentsOf(post.id);
  return {
    post: postView(post),
    comments: comments.map((c) => ({ id: c.id, body: c.body, status: c.status, authorId: c.authorId, username: c.username, createdAt: c.createdAt })),
    active: Boolean((await parent()).me?.active),
  };
}
