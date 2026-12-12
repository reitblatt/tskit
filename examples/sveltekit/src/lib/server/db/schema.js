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
  /** published | held (author only) | blocked (upload gate) | removed | deleted (by its author) */
  status: text().notNull(),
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
  /** published | removed | deleted */
  status: text().notNull(),
  createdAt: text('created_at').notNull(),
});

/** The tables above as DDL, applied at startup (db/index.js). */
export const CREATE_TABLES = `
  CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    username text NOT NULL UNIQUE,
    password_hash text NOT NULL,
    bio text NOT NULL DEFAULT '',
    created_at text NOT NULL,
    suspended_at text
  );
  CREATE TABLE IF NOT EXISTS posts (
    id text PRIMARY KEY,
    author_id text NOT NULL REFERENCES users(id),
    title text NOT NULL,
    body text NOT NULL,
    image_file text,
    image_mime text,
    status text NOT NULL,
    gate jsonb,
    created_at text NOT NULL,
    edited_at text
  );
  CREATE TABLE IF NOT EXISTS comments (
    id text PRIMARY KEY,
    post_id text NOT NULL REFERENCES posts(id),
    author_id text NOT NULL REFERENCES users(id),
    body text NOT NULL,
    status text NOT NULL,
    created_at text NOT NULL
  );
`;
