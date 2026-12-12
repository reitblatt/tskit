import { Link } from 'react-router';

/** Dates in UTC: the server's and the browser's rendering must match for hydration. */
export const when = (iso: string) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';

type CardPost = { id: string; title: string; body: string; username: string; createdAt: string; editedAt: string | null; imageFile: string | null };

export const PostImage = ({ post }: { post: Pick<CardPost, 'id' | 'imageFile'> }) =>
  post.imageFile ? <img src={`/posts/${post.id}/image`} alt="" data-testid="post-image" /> : null;

export const Byline = ({ post }: { post: Pick<CardPost, 'username' | 'createdAt' | 'editedAt'> }) => (
  <div className="muted small">
    by <Link to={`/users/${post.username}`}>@{post.username}</Link> · {when(post.createdAt)}
    {post.editedAt ? ' · edited' : ''}
  </div>
);

/** A feed entry (home, profile). */
export function PostCard({ post }: { post: CardPost }) {
  return (
    <article className="card" data-testid="feed-post" data-id={post.id}>
      <h2 style={{ margin: 0 }}>
        <Link to={`/posts/${post.id}`}>{post.title}</Link>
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
