import Link from 'next/link';

import type { PostWithAuthor } from '@/lib/posts';

export const when = (d: Date) => d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

export const PostImage = ({ post }: { post: { id: string; imageFile: string | null } }) =>
  // A plain <img>: the route checks visibility per request, which next/image's optimizer would bypass.
  post.imageFile ? <img src={`/posts/${post.id}/image`} alt="" data-testid="post-image" /> : null;

export const Byline = ({ post }: { post: PostWithAuthor }) => (
  <div className="muted small">
    by <Link href={`/users/${post.author.username}`}>@{post.author.username}</Link> · {when(post.createdAt)}
    {post.editedAt ? ' · edited' : ''}
  </div>
);

export function FeedCard({ post }: { post: PostWithAuthor }) {
  return (
    <article className="card" data-testid="feed-post" data-id={post.id}>
      <h2 style={{ margin: 0 }}>
        <Link href={`/posts/${post.id}`}>{post.title}</Link>
      </h2>
      <Byline post={post} />
      <PostImage post={post} />
      <p>
        {post.body.slice(0, 200)}
        {post.body.length > 200 ? '…' : ''}
      </p>
    </article>
  );
}
