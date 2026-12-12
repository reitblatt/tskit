import { moderationNoticeHtml, reportButtonHtml, uploadStatusHtml } from '@tskit/ui';
import { data, Form, Link } from 'react-router';

import { account, currentUser, services } from '../.server/http';
import { commentsOf, getPost, postView } from '../.server/queries';
import { RawHtml } from '../components/raw-html';
import { Byline, PostImage, when } from '../components/post-card';
import type { Route } from './+types/post';

export const meta = ({ data }: Route.MetaArgs) => [
  { title: `${!data || 'notAvailable' in data ? 'Not available' : (data.content?.title ?? `Post ${data.post.status}`)} · tskit example` },
];

const removedNotice = (ref: string, owner: boolean) => moderationNoticeHtml({ ref, state: 'removed', owner }, { appealHref: '/account' });

// Loader data is also served as `/posts/<id>.data`, so text the page doesn't show mustn't be in it:
// deleted posts and comments keep only their status, removed ones their text for their author only.
const hidden = (status: string, own: boolean) => status === 'deleted' || (status === 'removed' && !own);

export async function loader({ params, context }: Route.LoaderArgs) {
  const { db } = services(context);
  const user = currentUser(context);
  const post = await getPost(db, params.id);
  // Readers see published posts and placeholders for removed and deleted ones; authors also see
  // their held and blocked posts.
  if (!post || (post.authorId !== user?.id && (post.status === 'held' || post.status === 'blocked'))) return data({ notAvailable: true as const }, { status: 404 });
  const own = post.authorId === user?.id;
  const ref = `post:${post.id}`;
  const comments = (await commentsOf(db, post.id)).map((c) => {
    const mine = c.authorId === user?.id;
    const notice = c.status === 'removed' ? removedNotice(`comment:${c.id}`, mine) : '';
    if (hidden(c.status, mine)) return { id: c.id, status: c.status, notice, shown: false as const };
    return {
      id: c.id,
      status: c.status,
      notice,
      shown: true as const,
      body: c.body,
      username: c.username,
      createdAt: c.createdAt,
      mine,
      report: user && !mine ? reportButtonHtml(`comment:${c.id}`) : '',
    };
  });
  return {
    post: { id: post.id, status: post.status },
    content: hidden(post.status, own) ? null : postView(post),
    own,
    signedIn: Boolean(user),
    active: Boolean((await account(context))?.active),
    comments,
    notice: post.status === 'removed' ? removedNotice(ref, own) : '',
    uploadStatus: own && (post.status === 'held' || post.status === 'blocked') ? uploadStatusHtml({ ref, state: post.status, owner: true }) : '',
    report: user && !own && post.status === 'published' ? reportButtonHtml(ref) : '',
  };
}

export default function PostPage({ loaderData }: Route.ComponentProps) {
  if ('notAvailable' in loaderData) return <p data-testid="not-available">This post is not available.</p>;
  const { post, content, own, signedIn, active, comments, notice, uploadStatus, report } = loaderData;
  let card;
  if (post.status === 'deleted') {
    card = (
      <div className="card removed" data-testid="post-deleted">
        [deleted by author]
      </div>
    );
  } else if (!content) {
    card = <RawHtml className="card removed" html={notice} data-testid="post-removed" />;
  } else {
    card = (
      <article className={`card ${post.status === 'removed' ? 'removed' : ''}`} data-testid="post" data-id={post.id} data-status={post.status}>
        {notice ? <RawHtml html={notice} data-testid="post-removed-own" /> : null}
        {uploadStatus ? <RawHtml html={uploadStatus} /> : null}
        <h1 style={{ margin: 0 }}>{content.title}</h1>
        <Byline post={content} />
        <PostImage post={content} />
        <p data-testid="post-body">{content.body}</p>
        {signedIn ? (
          <div className="actions">
            {own ? (
              <>
                {post.status === 'published' ? <Link to={`/posts/${post.id}/edit`}>Edit</Link> : null}
                <Form className="inline" method="post" action={`/posts/${post.id}/delete`}>
                  <button className="link">Delete</button>
                </Form>
              </>
            ) : report ? (
              <RawHtml html={report} />
            ) : null}
          </div>
        ) : null}
      </article>
    );
  }
  return (
    <>
      {card}
      <h3>Comments</h3>
      {comments.map((c) =>
        c.status === 'deleted' ? (
          <div key={c.id} className="card removed" id={c.id} data-testid="comment-deleted">
            [deleted]
          </div>
        ) : !c.shown ? (
          <RawHtml key={c.id} className="card removed" id={c.id} html={c.notice} data-testid="comment-removed" />
        ) : (
          <div key={c.id} className={`card ${c.status === 'removed' ? 'removed' : ''}`} id={c.id} data-testid="comment" data-id={c.id}>
            {c.notice ? <RawHtml html={c.notice} /> : null}
            <div className="muted small">
              <Link to={`/users/${c.username}`}>@{c.username}</Link> · {when(c.createdAt)}
            </div>
            <div data-testid="comment-body">{c.body}</div>
            {signedIn ? (
              <div className="actions">
                {c.mine ? (
                  <Form className="inline" method="post" action={`/comments/${c.id}/delete`}>
                    <button className="link">Delete</button>
                  </Form>
                ) : (
                  <RawHtml html={c.report} />
                )}
              </div>
            ) : null}
          </div>
        ),
      )}
      {signedIn && active && post.status === 'published' ? (
        <Form method="post" action={`/posts/${post.id}/comments`}>
          <label>
            Add a comment <textarea name="body" required maxLength={2000} />
          </label>
          <p>
            <button data-testid="submit-comment">Comment</button>
          </p>
        </Form>
      ) : null}
    </>
  );
}
