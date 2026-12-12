import { newId, now } from '@tskit-examples/shared/app';
import { redirect } from 'react-router';

import { comments } from '../../database/schema';
import { back, field, notFound, readForm, requireActive, services } from '../.server/http';
import { getPost } from '../.server/queries';
import { syncToCoop } from '../.server/trust-safety';
import type { Route } from './+types/post-comments';

export async function action({ params, request, context }: Route.ActionArgs) {
  const user = await requireActive(context);
  const { db, ts } = services(context);
  const post = await getPost(db, params.id);
  if (!post || post.status !== 'published') throw notFound();
  const body = field(await readForm(request), 'body');
  if (!body) return back(`/posts/${post.id}`, 'Comment is empty');
  const c = { id: newId('c'), postId: post.id, authorId: user.id, body, status: 'published' as const, createdAt: now() };
  await db.transaction(async (tx) => {
    await tx.insert(comments).values(c);
    await syncToCoop(ts, tx, ts.ref('comment', c.id));
  });
  return redirect(`/posts/${post.id}#${c.id}`);
}
