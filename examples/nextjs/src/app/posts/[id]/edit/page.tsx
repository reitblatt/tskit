import { forbidden, notFound, redirect } from 'next/navigation';

import { editPost } from '@/app/actions';
import { Shell } from '@/components/shell';
import type { SearchParams } from '@/lib/pages';
import { getPost } from '@/lib/posts';
import { currentUser } from '@/lib/session';
import { tskit, userRef } from '@/lib/tskit';

export const metadata = { title: 'Edit' };

export default async function EditPost({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: SearchParams }) {
  const user = await currentUser();
  if (!user) redirect('/login');
  if (!(await (await tskit()).isActive(userRef(user.id)))) forbidden();
  const post = await getPost((await params).id);
  if (!post || post.authorId !== user.id || post.status !== 'published') notFound();
  return (
    <Shell flash={(await searchParams).flash}>
      <h1>Edit post</h1>
      <form action={editPost.bind(null, post.id)}>
        <label>
          Title <input type="text" name="title" required defaultValue={post.title} />
        </label>
        <label>
          Body <textarea name="body" required defaultValue={post.body} />
        </label>
        <p>
          <button>Save</button>
        </p>
      </form>
    </Shell>
  );
}
