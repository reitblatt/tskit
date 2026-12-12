import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';

import { db } from '#lib/server/db/index.js';
import { posts, users } from '#lib/server/db/schema.js';
import { listPosts, postView } from '#lib/server/posts.js';

export async function load({ params }) {
  const [u] = await db.select().from(users).where(eq(users.username, params.username));
  if (!u) error(404, 'No such user.');
  const published = await listPosts(and(eq(posts.authorId, u.id), eq(posts.status, 'published')));
  return {
    profile: { id: u.id, username: u.username, bio: u.bio, createdAt: u.createdAt, suspended: Boolean(u.suspendedAt) },
    posts: published.map(postView),
  };
}
