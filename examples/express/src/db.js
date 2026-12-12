import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';

/** A Kysely instance on the app's own database (tskit_express on the Postgres Coop's compose file starts). */
export function openDb(url) {
  return new Kysely({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 10 }) }) });
}

/** Creates the database named in `url` if the server doesn't have it yet. */
export async function ensureDatabase(url) {
  const name = new URL(url).pathname.slice(1);
  const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) await admin.query(`CREATE DATABASE "${name.replace(/"/g, '""')}"`);
  } finally {
    await admin.end();
  }
}

/** The app's tables. tskit's come from `ts.storage.migrate()` (server.js). */
export async function createTables(db) {
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id text PRIMARY KEY,
      username text NOT NULL UNIQUE,
      password_hash text NOT NULL,
      bio text NOT NULL DEFAULT '',
      created_at text NOT NULL,
      suspended_at text           -- set by the suspend effect
    );
    CREATE TABLE IF NOT EXISTS posts (
      id text PRIMARY KEY,
      author_id text NOT NULL REFERENCES users(id),
      title text NOT NULL,
      body text NOT NULL,
      image_file text,            -- under DATA_DIR/media; null without an image or once deleted
      image_mime text,
      -- published | held (author only) | blocked (upload gate) | removed | deleted (by its author)
      status text NOT NULL,
      gate jsonb,                 -- the upload gate's result
      created_at text NOT NULL,
      edited_at text
    );
    CREATE TABLE IF NOT EXISTS comments (
      id text PRIMARY KEY,
      post_id text NOT NULL REFERENCES posts(id),
      author_id text NOT NULL REFERENCES users(id),
      body text NOT NULL,
      status text NOT NULL,       -- published | removed | deleted
      created_at text NOT NULL
    );
  `.execute(db);
}
