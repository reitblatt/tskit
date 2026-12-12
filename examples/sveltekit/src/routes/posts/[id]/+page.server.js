import { error } from '@sveltejs/kit';

import { commentsOf, getPost, postView, visible } from '#lib/server/posts.js';

// The page data is also served as JSON (`__data.json`), so text the page doesn't show mustn't be in
// it: deleted posts and comments keep only their status, removed ones their text for their author only.
const hidden = (status, own) => status === 'deleted' || (status === 'removed' && !own);

export async function load({ params, locals, parent }) {
  const post = await getPost(params.id);
  if (!visible(post, locals.user)) error(404, { message: 'This post is not available.', notAvailable: true });
  const mine = (row) => row.authorId === locals.user?.id;
  const comments = await commentsOf(post.id);
  return {
    post: hidden(post.status, mine(post)) ? { id: post.id, status: post.status } : postView(post),
    comments: comments.map((c) =>
      hidden(c.status, mine(c))
        ? { id: c.id, status: c.status }
        : { id: c.id, body: c.body, status: c.status, authorId: c.authorId, username: c.username, createdAt: c.createdAt },
    ),
    active: Boolean((await parent()).me?.active),
  };
}
