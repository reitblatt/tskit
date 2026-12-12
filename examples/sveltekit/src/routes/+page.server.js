import { eq } from 'drizzle-orm';

import { posts } from '#lib/server/db/schema.js';
import { listPosts, postView } from '#lib/server/posts.js';

export async function load({ parent }) {
  const feed = await listPosts(eq(posts.status, 'published'), 50);
  return { posts: feed.map(postView), active: Boolean((await parent()).me?.active) };
}
