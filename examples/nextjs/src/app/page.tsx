import { FeedCard } from '@/components/post-card';
import { Shell } from '@/components/shell';
import type { SearchParams } from '@/lib/pages';
import { publishedPosts } from '@/lib/posts';
import { currentUser } from '@/lib/session';
import { tskit, userRef } from '@/lib/tskit';

export const metadata = { title: 'Home' };

export default async function Home({ searchParams }: { searchParams: SearchParams }) {
  const user = await currentUser();
  const active = user ? await (await tskit()).isActive(userRef(user.id)) : false;
  const posts = await publishedPosts({}, 50);
  return (
    <Shell flash={(await searchParams).flash}>
      {!user ? null : active ? (
        // A route handler, not a server action: multipart uploads up to 10 MB, and a 403 for suspended users.
        <form className="card" method="post" action="/posts" encType="multipart/form-data" data-testid="new-post-form">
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
        </form>
      ) : (
        <p className="banner" data-testid="posting-suspended">
          Your account is suspended: you cannot post.
        </p>
      )}
      {posts.length ? posts.map((p) => <FeedCard key={p.id} post={p} />) : <p className="muted">No posts yet.</p>}
    </Shell>
  );
}
