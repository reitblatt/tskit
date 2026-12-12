// The app's database: Drizzle ORM on a node-postgres pool (tskit_sveltekit on the Postgres Coop's
// compose file starts). tskit's tables live there too (`ts.storage.migrate()`, app.js).
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

import { DATABASE_URL } from '../env.js';
import * as schema from './schema.js';

// The pool connects on first use (`init` in hooks.server.js), not on import: `vite build` imports this.
export const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
export const db = drizzle({ client: pool, schema });

/** Creates the database if the server doesn't have it yet, then the app's tables. */
export async function prepareDatabase() {
  const name = new URL(DATABASE_URL).pathname.slice(1);
  const admin = new pg.Client({ connectionString: Object.assign(new URL(DATABASE_URL), { pathname: '/postgres' }).toString() });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) await admin.query(`CREATE DATABASE "${name.replace(/"/g, '""')}"`);
  } finally {
    await admin.end();
  }
  await pool.query(schema.CREATE_TABLES);
}
