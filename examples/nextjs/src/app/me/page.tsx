import { elementHtml, uploadStatusHtml } from '@tskit/ui/html';
import { redirect } from 'next/navigation';

import { deletePost } from '@/app/actions';
import { PostImage } from '@/components/post-card';
import { RawHtml } from '@/components/raw-html';
import { Shell } from '@/components/shell';
import { prisma } from '@/lib/db';
import type { SearchParams } from '@/lib/pages';
import { currentUser } from '@/lib/session';
import { postRef, tskit } from '@/lib/tskit';

export const metadata = { title: 'My posts' };

export default async function MyPosts({ searchParams }: { searchParams: SearchParams }) {
  const user = await currentUser();
  if (!user) redirect('/login');
  const ts = await tskit();
  const posts = await prisma.post.findMany({ where: { authorId: user.id, status: { not: 'deleted' } }, orderBy: { createdAt: 'desc' } });
  // The decision on each post its author can appeal, or has appealed.
  const decisions = await Promise.all(posts.map(async (p) => (await ts.status(postRef(p.id))).enforcements.find((e) => e.canAppeal || e.appeal)));
  return (
    <Shell flash={(await searchParams).flash}>
      <h1>My posts</h1>
      {posts.length ? null : <p className="muted">You have not posted anything yet.</p>}
      {posts.map((p, i) => (
        <div key={p.id} className="card" data-testid="my-post" data-id={p.id} data-status={p.status}>
          <a href={`/posts/${p.id}`}>{p.title}</a>
          <PostImage post={p} />
          <RawHtml html={uploadStatusHtml({ ref: `post:${p.id}`, state: p.status, owner: true })} />
          {decisions[i] ? <RawHtml html={elementHtml('ts-appeal-form', { enforcement: decisions[i].id })} /> : null}
          <form action={deletePost.bind(null, p.id)}>
            <button data-testid="delete">Delete</button>
          </form>
        </div>
      ))}
    </Shell>
  );
}
