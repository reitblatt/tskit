import { moderationNoticeHtml, reportButtonHtml, uploadStatusHtml } from '@/lib/ui';
import { notFound } from 'next/navigation';

import { addComment, deleteComment, deletePost } from '@/app/actions';
import { Byline, PostImage, when } from '@/components/post-card';
import { RawHtml } from '@/components/raw-html';
import { Shell } from '@/components/shell';
import { prisma } from '@/lib/db';
import type { SearchParams } from '@/lib/pages';
import { getPost, visible } from '@/lib/posts';
import { currentUser } from '@/lib/session';
import { tskit, userRef } from '@/lib/tskit';

type Props = { params: Promise<{ id: string }>; searchParams: SearchParams };

const removedNotice = (ref: string, owner: boolean) => moderationNoticeHtml({ ref, state: 'removed', owner }, { appealHref: '/account' });

export async function generateMetadata({ params }: Props) {
  const post = await getPost((await params).id);
  return { title: post && post.status === 'published' ? post.title : 'Post' };
}

/** A post the viewer may see: published, or their own (any status but deleted), or removed (placeholder). */
export default async function PostPage({ params, searchParams }: Props) {
  const user = await currentUser();
  const post = await getPost((await params).id);
  // app/posts/[id]/not-found.tsx: "This post is not available."
  if (!post || !visible(post, user?.id)) notFound();
  const active = user ? await (await tskit()).isActive(userRef(user.id)) : false;
  const comments = await prisma.comment.findMany({ where: { postId: post.id }, include: { author: { select: { username: true } } }, orderBy: { createdAt: 'asc' } });
  const own = post.authorId === user?.id;

  let card;
  if (post.status === 'deleted') {
    card = (
      <div className="card removed" data-testid="post-deleted">
        [deleted by author]
      </div>
    );
  } else if (post.status === 'removed' && !own) {
    card = (
      <div className="card removed" data-testid="post-removed">
        <RawHtml html={removedNotice(`post:${post.id}`, false)} />
      </div>
    );
  } else {
    card = (
      <article className={`card ${post.status === 'removed' ? 'removed' : ''}`} data-testid="post" data-id={post.id} data-status={post.status}>
        {post.status === 'removed' ? (
          <div data-testid="post-removed-own">
            <RawHtml html={removedNotice(`post:${post.id}`, true)} />
          </div>
        ) : null}
        {own && (post.status === 'held' || post.status === 'blocked') ? <RawHtml html={uploadStatusHtml({ ref: `post:${post.id}`, state: post.status, owner: true })} /> : null}
        <h1 style={{ margin: 0 }}>{post.title}</h1>
        <Byline post={post} />
        <PostImage post={post} />
        <p data-testid="post-body">{post.body}</p>
        {user ? (
          <div className="actions">
            {own ? (
              <>
                {post.status === 'published' ? <a href={`/posts/${post.id}/edit`}>Edit</a> : null}
                <form className="inline" action={deletePost.bind(null, post.id)}>
                  <button className="link">Delete</button>
                </form>
              </>
            ) : post.status === 'published' ? (
              <RawHtml html={reportButtonHtml(`post:${post.id}`)} />
            ) : null}
          </div>
        ) : null}
      </article>
    );
  }

  return (
    <Shell flash={(await searchParams).flash}>
      {card}
      <h3>Comments</h3>
      {comments.map((c) => {
        const mine = c.authorId === user?.id;
        if (c.status === 'deleted') {
          return (
            <div key={c.id} className="card removed" id={c.id} data-testid="comment-deleted">
              [deleted]
            </div>
          );
        }
        if (c.status === 'removed' && !mine) {
          return (
            <div key={c.id} className="card removed" id={c.id} data-testid="comment-removed">
              <RawHtml html={removedNotice(`comment:${c.id}`, false)} />
            </div>
          );
        }
        return (
          <div key={c.id} className={`card ${c.status === 'removed' ? 'removed' : ''}`} id={c.id} data-testid="comment" data-id={c.id}>
            {c.status === 'removed' ? <RawHtml html={removedNotice(`comment:${c.id}`, true)} /> : null}
            <div className="muted small">
              <a href={`/users/${c.author.username}`}>@{c.author.username}</a> · {when(c.createdAt)}
            </div>
            <div data-testid="comment-body">{c.body}</div>
            {user ? (
              <div className="actions">
                {mine ? (
                  <form className="inline" action={deleteComment.bind(null, c.id)}>
                    <button className="link">Delete</button>
                  </form>
                ) : (
                  <RawHtml html={reportButtonHtml(`comment:${c.id}`)} />
                )}
              </div>
            ) : null}
          </div>
        );
      })}
      {user && active && post.status === 'published' ? (
        <form action={addComment.bind(null, post.id)}>
          <label>
            Add a comment <textarea name="body" required maxLength={2000} />
          </label>
          <p>
            <button data-testid="submit-comment">Comment</button>
          </p>
        </form>
      ) : null}
    </Shell>
  );
}
