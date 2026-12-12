// Post and comment queries the pages share.
import { asc, desc, eq, getTableColumns } from 'drizzle-orm';

import { db } from './db/index.js';
import { comments, posts, users } from './db/schema.js';

const postsWithAuthor = () =>
  db
    .select({ ...getTableColumns(posts), username: users.username })
    .from(posts)
    .innerJoin(users, eq(users.id, posts.authorId));

export const getPost = async (id) => (await postsWithAuthor().where(eq(posts.id, id)))[0];

/** Newest first; `where` on the posts table. */
export const listPosts = (where, limit) => {
  const q = postsWithAuthor().where(where).orderBy(desc(posts.createdAt));
  return limit ? q.limit(limit) : q;
};

export const commentsOf = (postId) =>
  db
    .select({ ...getTableColumns(comments), username: users.username })
    .from(comments)
    .innerJoin(users, eq(users.id, comments.authorId))
    .where(eq(comments.postId, postId))
    .orderBy(asc(comments.createdAt));

/** Readers see published posts and placeholders for removed and deleted ones; authors also see their held and blocked posts. */
export const visible = (post, user) => Boolean(post) && (post.authorId === user?.id || !['held', 'blocked'].includes(post.status));

/** Only published posts can be edited: an author could otherwise swap in worse content after review. */
export const editable = (post, user) => Boolean(post) && post.authorId === user.id && post.status === 'published';

/** The fields a page needs (no gate result or file names). */
export const postView = (p) => ({
  id: p.id,
  title: p.title,
  body: p.body,
  status: p.status,
  authorId: p.authorId,
  username: p.username,
  hasImage: Boolean(p.imageFile),
  createdAt: p.createdAt,
  editedAt: p.editedAt,
});
