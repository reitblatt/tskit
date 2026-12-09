// Drops and recreates the forum's database (E2E runs start empty). Only databases whose name
// starts with tskit_, so a mistyped DATABASE_URL can't drop anything else on the server.
import pg from 'pg';

import { DEFAULT_DATABASE_URL } from '../src/db.js';

const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
const name = url.pathname.slice(1);
if (!/^tskit_[a-z0-9_]+$/.test(name)) {
  console.error(`refusing to reset database '${name}': its name must start with tskit_`);
  process.exit(1);
}
url.pathname = '/postgres';
const admin = new pg.Client({ connectionString: url.toString() });
await admin.connect();
try {
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  console.log(`reset database ${name}`);
} finally {
  await admin.end();
}
