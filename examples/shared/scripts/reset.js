#!/usr/bin/env node
// Fresh state for an E2E run: drops and recreates a Postgres database (`--db postgres://…`) and
// deletes a data directory (`--dir`, e.g. .data/e2e with the media files and a SQLite database).
// Only databases named tskit_*, and only directories inside the current directory, so a mistyped
// argument can't delete anything else.
import { rmSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import pg from 'pg';

const { values } = parseArgs({ options: { db: { type: 'string' }, dir: { type: 'string', multiple: true } } });

for (const dir of values.dir ?? []) {
  const abs = resolve(dir);
  const rel = relative(process.cwd(), abs);
  if (!rel || rel.startsWith('..')) {
    console.error(`refusing to delete ${abs}: not inside ${process.cwd()}`);
    process.exit(1);
  }
  rmSync(abs, { recursive: true, force: true });
}

if (values.db && /^postgres(ql)?:/.test(values.db)) {
  const url = new URL(values.db);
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
  } finally {
    await admin.end();
  }
}
