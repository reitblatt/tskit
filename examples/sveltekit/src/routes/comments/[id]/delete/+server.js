import { error } from '@sveltejs/kit';
import { and, eq, ne } from 'drizzle-orm';

import { commentRef, ts } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { comments } from '#lib/server/db/schema.js';
import { back, requireUser } from '#lib/server/guards.js';
import { syncToCoop } from '#lib/server/trust-safety.js';

export async function POST({ params, locals }) {
  const user = requireUser(locals);
  const [c] = await db.select().from(comments).where(eq(comments.id, params.id));
  if (!c || c.authorId !== user.id) error(404, 'Not found.');
  await db.transaction(async (tx) => {
    await tx
      .update(comments)
      .set({ status: 'deleted' })
      .where(and(eq(comments.id, c.id), ne(comments.status, 'deleted')));
    await syncToCoop(ts, tx, commentRef(c.id));
  });
  back(`/posts/${c.postId}`, 'Comment deleted');
}
