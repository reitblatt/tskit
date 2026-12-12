import { and, eq, ne } from 'drizzle-orm';

import { comments } from '../../database/schema';
import { back, notFound, requireUser, services } from '../.server/http';
import { syncToCoop } from '../.server/trust-safety';
import type { Route } from './+types/comment-delete';

export async function action({ params, context }: Route.ActionArgs) {
  const user = requireUser(context);
  const { db, ts } = services(context);
  const c = await db.query.comments.findFirst({ where: eq(comments.id, params.id) });
  if (!c || c.authorId !== user.id) throw notFound();
  await db.transaction(async (tx) => {
    await tx
      .update(comments)
      .set({ status: 'deleted' })
      .where(and(eq(comments.id, c.id), ne(comments.status, 'deleted')));
    await syncToCoop(ts, tx, ts.ref('comment', c.id));
  });
  return back(`/posts/${c.postId}`, 'Comment deleted');
}
