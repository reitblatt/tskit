import { desc, eq } from 'drizzle-orm';
import { Form } from 'react-router';

import { posts } from '../../database/schema';
import { account, currentUser, services } from '../.server/http';
import { postsWithAuthor, postView } from '../.server/queries';
import { PostCard } from '../components/post-card';
import type { Route } from './+types/home';

export const meta = () => [{ title: 'Home · tskit example' }];

export async function loader({ context }: Route.LoaderArgs) {
  const { db } = services(context);
  const feed = await postsWithAuthor(db).where(eq(posts.status, 'published')).orderBy(desc(posts.createdAt)).limit(50);
  return { signedIn: Boolean(currentUser(context)), active: Boolean((await account(context))?.active), posts: feed.map(postView) };
}

export default function Home({ loaderData: { signedIn, active, posts } }: Route.ComponentProps) {
  return (
    <>
      {signedIn && active ? (
        <Form className="card" method="post" action="/posts" encType="multipart/form-data" data-testid="new-post-form">
          <label>
            Title <input type="text" name="title" required maxLength={140} />
          </label>
          <label>
            Body <textarea name="body" required maxLength={5000} />
          </label>
          <label>
            Image (optional) <input type="file" name="image" accept="image/png,image/jpeg,image/gif,image/webp" />
          </label>
          <p>
            <button data-testid="submit-post">Post</button>
          </p>
        </Form>
      ) : signedIn ? (
        <p className="banner" data-testid="posting-suspended">
          Your account is suspended: you cannot post.
        </p>
      ) : null}
      {posts.length ? posts.map((p) => <PostCard key={p.id} post={p} />) : <p className="muted">No posts yet.</p>}
    </>
  );
}
