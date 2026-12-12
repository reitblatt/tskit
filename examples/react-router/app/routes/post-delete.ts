import { eq } from 'drizzle-orm';

import { posts } from '../../database/schema';
import { back, notFound, requireUser, services } from '../.server/http';
import { getPost } from '../.server/queries';
import { syncToCoop } from '../.server/trust-safety';
import type { Route } from './+types/post-delete';

export async function action({ params, context }: Route.ActionArgs) {
  const user = requireUser(context);
  const { db, ts, media } = services(context);
  const post = await getPost(db, params.id);
  if (!post || post.authorId !== user.id) throw notFound();
  if (post.status !== 'deleted') {
    await db.transaction(async (tx) => {
      await tx.update(posts).set({ status: 'deleted', imageFile: null }).where(eq(posts.id, post.id));
      await syncToCoop(ts, tx, ts.ref('post', post.id));
    });
    if (post.imageFile) media.delete(post.imageFile);
  }
  return back('/me', 'Post deleted');
}
