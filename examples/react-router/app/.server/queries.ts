import { eq, getTableColumns } from 'drizzle-orm';

import { comments, posts, users } from '../../database/schema';
import type { Db } from '../../database/db';

/** Posts with their author's username. */
export const postsWithAuthor = (db: Db) =>
  db
    .select({ ...getTableColumns(posts), username: users.username })
    .from(posts)
    .innerJoin(users, eq(users.id, posts.authorId))
    .$dynamic();

export const getPost = async (db: Db, id: string) => (await postsWithAuthor(db).where(eq(posts.id, id)))[0];

export const commentsOf = (db: Db, postId: string) =>
  db
    .select({ ...getTableColumns(comments), username: users.username })
    .from(comments)
    .innerJoin(users, eq(users.id, comments.authorId))
    .where(eq(comments.postId, postId))
    .orderBy(comments.createdAt);

export type PostRow = NonNullable<Awaited<ReturnType<typeof getPost>>>;

/** What pages may send to the browser (loader data is also served as `.data`): no gate result or file name. */
export const postView = (p: PostRow) => ({
  id: p.id,
  title: p.title,
  body: p.body,
  status: p.status,
  username: p.username,
  createdAt: p.createdAt,
  editedAt: p.editedAt,
  hasImage: Boolean(p.imageFile),
});
