// The app's database: @fastify/postgres (a node-postgres pool as `app.pg`) on tskit_fastify, the
// app's tables, and `app.transact(fn)`, the transaction every write runs in.
import fastifyPostgres from '@fastify/postgres';
import fp from 'fastify-plugin';
import pg from 'pg';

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

// tskit's tables come from `ts.storage.migrate()` (trust-safety.js).
const TABLES = `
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
`;

export default fp(
  async function db(app, { connectionString }) {
    await app.register(fastifyPostgres, { connectionString, max: 10 });
    await app.pg.query(TABLES);

    // node-postgres clients don't say whether they are in a transaction; tskit's `{ tx }` must be
    // one, so transact() remembers the clients it opened one on.
    const open = new WeakSet();
    app.decorate('transact', (fn) =>
      app.pg.transact(async (client) => {
        open.add(client);
        try {
          return await fn(client);
        } finally {
          open.delete(client);
        }
      }),
    );
    app.decorate('inTransaction', (handle) => open.has(handle));
  },
  { name: 'db' },
);
