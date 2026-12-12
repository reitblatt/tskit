import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text().primaryKey(),
  username: text().notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  bio: text().notNull().default(''),
  createdAt: text('created_at').notNull(),
  // Set by the suspend effect.
  suspendedAt: text('suspended_at'),
});

export const posts = sqliteTable(
  'posts',
  {
    id: text().primaryKey(),
    authorId: text('author_id')
      .notNull()
      .references(() => users.id),
    title: text().notNull(),
    body: text().notNull(),
    // Under DATA_DIR/media; null without an image or once deleted.
    imageFile: text('image_file'),
    imageMime: text('image_mime'),
    // published | held (author only) | blocked (upload gate) | removed | deleted (by its author)
    status: text().notNull(),
    // The upload gate's result.
    gate: text({ mode: 'json' }),
    createdAt: text('created_at').notNull(),
    editedAt: text('edited_at'),
  },
  (t) => [index('posts_author').on(t.authorId, t.createdAt), index('posts_status').on(t.status, t.createdAt)],
);

export const comments = sqliteTable(
  'comments',
  {
    id: text().primaryKey(),
    postId: text('post_id')
      .notNull()
      .references(() => posts.id),
    authorId: text('author_id')
      .notNull()
      .references(() => users.id),
    body: text().notNull(),
    // published | removed | deleted
    status: text().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('comments_post').on(t.postId, t.createdAt), index('comments_author').on(t.authorId, t.createdAt)],
);

/**
 * The tables above as SQL. Drizzle Kit (`drizzle-kit generate`) would write this from the schema;
 * it isn't a dependency here because its esbuild needs an install script.
 */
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
  gate text,
  created_at text NOT NULL,
  edited_at text
);
CREATE INDEX IF NOT EXISTS posts_author ON posts (author_id, created_at);
CREATE INDEX IF NOT EXISTS posts_status ON posts (status, created_at);
CREATE TABLE IF NOT EXISTS comments (
  id text PRIMARY KEY,
  post_id text NOT NULL REFERENCES posts(id),
  author_id text NOT NULL REFERENCES users(id),
  body text NOT NULL,
  status text NOT NULL,
  created_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_post ON comments (post_id, created_at);
CREATE INDEX IF NOT EXISTS comments_author ON comments (author_id, created_at);
`;
