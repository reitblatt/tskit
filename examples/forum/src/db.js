import { randomBytes } from 'node:crypto';

import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';

/** A database of its own on the Postgres that Coop's compose file starts; Coop's databases are not touched. */
export const DEFAULT_DATABASE_URL = 'postgres://postgres:postgres123@localhost:5432/tskit_forum';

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

/** The forum's own tables. tskit's tables come from `migrate` (see server.js). */
export async function createTables(db) {
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id text PRIMARY KEY,
      username text NOT NULL UNIQUE,
      password_hash text NOT NULL,
      bio text NOT NULL DEFAULT '',
      created_at text NOT NULL,
      suspended_at text         -- set by the suspend effect
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id text PRIMARY KEY,
      user_id text NOT NULL REFERENCES users(id),
      created_at text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS posts (
      id text PRIMARY KEY,
      author_id text NOT NULL REFERENCES users(id),
      title text NOT NULL,
      body text NOT NULL,
      created_at text NOT NULL,
      edited_at text,
      deleted_at text,          -- deleted by its author
      removed_at text           -- set by the remove effect
    );
    CREATE TABLE IF NOT EXISTS comments (
      id text PRIMARY KEY,
      post_id text NOT NULL REFERENCES posts(id),
      author_id text NOT NULL REFERENCES users(id),
      body text NOT NULL,
      created_at text NOT NULL,
      edited_at text,
      deleted_at text,
      removed_at text
    );
  `.execute(db);
}

export const now = () => new Date().toISOString();

// IDs must be globally unique and never reused: Coop keeps item history
// forever, so an id reused after a local DB reset would attach new content to
// an old item's history, strikes and decisions in Coop.
export const newId = (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`;
