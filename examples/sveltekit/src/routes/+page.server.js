import { eq } from 'drizzle-orm';

import { posts } from '#lib/server/db/schema.js';
import { isActive } from '#lib/server/guards.js';
import { listPosts, postView } from '#lib/server/posts.js';

export async function load({ locals }) {
  const feed = await listPosts(eq(posts.status, 'published'), 50);
  return { posts: feed.map(postView), active: await isActive(locals.user) };
}
