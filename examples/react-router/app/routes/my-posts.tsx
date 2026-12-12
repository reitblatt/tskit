import { elementHtml, uploadStatusHtml } from '@tskit/ui';
import { and, desc, eq, ne } from 'drizzle-orm';
import { Form, Link } from 'react-router';

import { posts } from '../../database/schema';
import { requireUser, services } from '../.server/http';
import { PostImage } from '../components/post-card';
import { RawHtml } from '../components/raw-html';
import type { Route } from './+types/my-posts';

export const meta = () => [{ title: 'My posts · tskit example' }];

export async function loader({ context }: Route.LoaderArgs) {
  const user = requireUser(context);
  const { db, ts } = services(context);
  const mine = await db
    .select()
    .from(posts)
    .where(and(eq(posts.authorId, user.id), ne(posts.status, 'deleted')))
    .orderBy(desc(posts.createdAt));
  return {
    posts: await Promise.all(
      mine.map(async (p) => {
        // The decision on the post its author can appeal, or has appealed.
        const decision = (await ts.status(ts.ref('post', p.id))).enforcements.find((e) => e.canAppeal || e.appeal);
        return {
          id: p.id,
          title: p.title,
          status: p.status,
          hasImage: Boolean(p.imageFile),
          uploadStatus: uploadStatusHtml({ ref: `post:${p.id}`, state: p.status, owner: true }),
          appeal: decision ? elementHtml('ts-appeal-form', { enforcement: decision.id }) : '',
        };
      }),
    ),
  };
}

export default function MyPosts({ loaderData: { posts } }: Route.ComponentProps) {
  return (
    <>
      <h1>My posts</h1>
      {posts.length ? null : <p className="muted">You have not posted anything yet.</p>}
      {posts.map((p) => (
        <div key={p.id} className="card" data-testid="my-post" data-id={p.id} data-status={p.status}>
          <Link to={`/posts/${p.id}`}>{p.title}</Link>
          <PostImage post={p} />
          <RawHtml html={p.uploadStatus} />
          {p.appeal ? <RawHtml html={p.appeal} /> : null}
          <Form method="post" action={`/posts/${p.id}/delete`}>
            <button data-testid="delete">Delete</button>
          </Form>
        </div>
      ))}
    </>
  );
}
