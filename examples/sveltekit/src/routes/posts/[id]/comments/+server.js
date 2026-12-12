import { newId, now } from '@tskit-examples/shared/app';
import { error, redirect } from '@sveltejs/kit';

import { commentRef, ts } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { comments } from '#lib/server/db/schema.js';
import { back, requireActive } from '#lib/server/guards.js';
import { getPost } from '#lib/server/posts.js';
import { syncToCoop } from '#lib/server/trust-safety.js';

export async function POST({ params, locals, request }) {
  const user = await requireActive(locals);
  const post = await getPost(params.id);
  if (!post || post.status !== 'published') error(404, 'Not found.');
  const body = String((await request.formData()).get('body') ?? '').trim();
  if (!body) back(`/posts/${post.id}`, 'Comment is empty');
  const c = { id: newId('c'), postId: post.id, authorId: user.id, body, status: 'published', createdAt: now() };
  await db.transaction(async (tx) => {
    await tx.insert(comments).values(c);
    await syncToCoop(ts, tx, commentRef(c.id));
  });
  redirect(303, `/posts/${post.id}#${c.id}`);
}
