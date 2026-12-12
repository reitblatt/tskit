import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema>;
/** The handle `db.transaction()` passes to its callback. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Creates the database named in `url` if the server doesn't have it yet. */
async function ensureDatabase(url: string) {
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

/** Drizzle on a node-postgres pool, with the app's migrations (`migrationsFolder`, from drizzle-kit) applied. */
export async function openDb(url: string, migrationsFolder: string) {
  await ensureDatabase(url);
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder });
  return { db, pool };
}
