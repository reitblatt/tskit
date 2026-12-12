// The app's tables. tskit's come from `ts.storage.migrate()` (app/.server/services.ts).
// `pnpm db:generate` writes the migration for a change here into ./drizzle.
import { jsonb, pgTable, text } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: text().primaryKey(),
  username: text().notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  bio: text().notNull().default(''),
  createdAt: text('created_at').notNull(),
  /** Set by the suspend effect. */
  suspendedAt: text('suspended_at'),
});

export type PostStatus = 'published' | 'held' | 'blocked' | 'removed' | 'deleted';

export const posts = pgTable('posts', {
  id: text().primaryKey(),
  authorId: text('author_id')
    .notNull()
    .references(() => users.id),
  title: text().notNull(),
  body: text().notNull(),
  /** Under DATA_DIR/media; null without an image or once deleted. */
  imageFile: text('image_file'),
  imageMime: text('image_mime'),
  /** held: author only; blocked: by the upload gate; deleted: by its author. */
  status: text().$type<PostStatus>().notNull(),
  /** The upload gate's result. */
  gate: jsonb(),
  createdAt: text('created_at').notNull(),
  editedAt: text('edited_at'),
});

export const comments = pgTable('comments', {
  id: text().primaryKey(),
  postId: text('post_id')
    .notNull()
    .references(() => posts.id),
  authorId: text('author_id')
    .notNull()
    .references(() => users.id),
  body: text().notNull(),
  status: text().$type<'published' | 'removed' | 'deleted'>().notNull(),
  createdAt: text('created_at').notNull(),
});

export type User = typeof users.$inferSelect;
export type Post = typeof posts.$inferSelect;
export type Comment = typeof comments.$inferSelect;
