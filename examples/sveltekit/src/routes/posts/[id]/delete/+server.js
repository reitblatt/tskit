import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';

import { media, postRef, ts } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { posts } from '#lib/server/db/schema.js';
import { back, requireUser } from '#lib/server/guards.js';
import { getPost } from '#lib/server/posts.js';
import { syncToCoop } from '#lib/server/trust-safety.js';

export async function POST({ params, locals }) {
  const user = requireUser(locals);
  const post = await getPost(params.id);
  if (!post || post.authorId !== user.id) error(404, 'Not found.');
  if (post.status !== 'deleted') {
    await db.transaction(async (tx) => {
      await tx.update(posts).set({ status: 'deleted', imageFile: null }).where(eq(posts.id, post.id));
      await syncToCoop(ts, tx, postRef(post.id));
    });
    if (post.imageFile) media.delete(post.imageFile);
  }
  back('/me', 'Post deleted');
}
