import { now } from '@tskit-examples/shared/app';
import { and, eq } from 'drizzle-orm';
import { Form, redirect, type RouterContextProvider } from 'react-router';

import { posts } from '../../database/schema';
import { back, field, notFound, readForm, requireActive, services } from '../.server/http';
import { getPost } from '../.server/queries';
import { syncToCoop } from '../.server/trust-safety';
import type { Route } from './+types/post-edit';

export const meta = () => [{ title: 'Edit · tskit example' }];

// Only published posts can be edited: an author could otherwise swap in worse content after review.
async function editable(context: Readonly<RouterContextProvider>, id: string) {
  const user = await requireActive(context);
  const post = await getPost(services(context).db, id);
  if (!post || post.authorId !== user.id || post.status !== 'published') throw notFound();
  return post;
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const { id, title, body } = await editable(context, params.id);
  return { id, title, body };
}

export async function action({ params, request, context }: Route.ActionArgs) {
  const post = await editable(context, params.id);
  const { db, ts } = services(context);
  const form = await readForm(request);
  const title = field(form, 'title');
  const body = field(form, 'body');
  if (!title || !body) return back(`/posts/${post.id}/edit`, 'Title and body are required');
  await db.transaction(async (tx) => {
    await tx
      .update(posts)
      .set({ title, body, editedAt: now() })
      .where(and(eq(posts.id, post.id), eq(posts.status, 'published')));
    await syncToCoop(ts, tx, ts.ref('post', post.id));
  });
  return redirect(`/posts/${post.id}`);
}

export default function EditPost({ loaderData: post }: Route.ComponentProps) {
  return (
    <>
      <h1>Edit post</h1>
      <Form method="post">
        <label>
          Title <input type="text" name="title" required defaultValue={post.title} />
        </label>
        <label>
          Body <textarea name="body" required defaultValue={post.body} />
        </label>
        <p>
          <button>Save</button>
        </p>
      </Form>
    </>
  );
}
