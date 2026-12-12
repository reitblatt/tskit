import { error, redirect } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { now } from '@tskit-examples/shared/app';

import { postRef, ts } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { posts } from '#lib/server/db/schema.js';
import { back, requireActive } from '#lib/server/guards.js';
import { editable, getPost } from '#lib/server/posts.js';
import { syncToCoop } from '#lib/server/trust-safety.js';

async function editablePost(params, locals) {
  const user = await requireActive(locals);
  const post = await getPost(params.id);
  if (!editable(post, user)) error(404, 'Not found.');
  return post;
}

export async function load({ params, locals }) {
  const post = await editablePost(params, locals);
  return { post: { id: post.id, title: post.title, body: post.body } };
}

export const actions = {
  default: async ({ params, locals, request }) => {
    const post = await editablePost(params, locals);
    const form = await request.formData();
    const title = String(form.get('title') ?? '').trim();
    const body = String(form.get('body') ?? '').trim();
    if (!title || !body) back(`/posts/${post.id}/edit`, 'Title and body are required');
    await db.transaction(async (tx) => {
      await tx
        .update(posts)
        .set({ title, body, editedAt: now() })
        .where(and(eq(posts.id, post.id), eq(posts.status, 'published')));
      await syncToCoop(ts, tx, postRef(post.id));
    });
    redirect(303, `/posts/${post.id}`);
  },
};
