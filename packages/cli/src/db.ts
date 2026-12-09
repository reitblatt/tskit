import { existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Storage } from '@tskit/core';
import { kyselyStorage, nodeSqlite } from '@tskit/kysely';
import { Kysely, PostgresDialect, SqliteDialect } from 'kysely';

/** `pg` from the app's node_modules (it is the app's driver), else from the CLI's own. */
async function importPg(from: string): Promise<{ Pool: new (o: { connectionString: string; max?: number }) => unknown }> {
  let path: string | undefined;
  try {
    path = createRequire(resolve(from, 'package.json')).resolve('pg');
  } catch {
    // Not installed in the app: try the CLI's own resolution.
  }
  try {
    const mod = (await import(path ? pathToFileURL(path).href : 'pg')) as { default?: unknown };
    return (mod.default ?? mod) as never;
  } catch {
    throw new Error('--db postgres://… needs the pg package: install it in the app (pnpm add pg)');
  }
}

/**
 * Opens the app's database: `postgres://…` / `postgresql://…`, or a SQLite file, which must exist
 * unless `create` is set (`tskit migrate`, for quick starts).
 */
export async function openStorage(db: string, opts: { from: string; prefix?: string; schema?: string; create?: boolean }): Promise<{ storage: Storage; close: () => Promise<void> }> {
  const storageOpts = { tablePrefix: opts.prefix, schema: opts.schema };
  let kysely: Kysely<unknown>;
  if (/^postgres(ql)?:\/\//.test(db)) {
    const pg = await importPg(opts.from);
    kysely = new Kysely({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: db, max: 4 }) as never }) });
    return { storage: kyselyStorage(kysely, { ...storageOpts, dialect: 'postgres' }), close: () => kysely.destroy() };
  }
  // Anything else with a scheme is a mistyped URL, not a file name: never create a SQLite file from it.
  if (/^[a-z][a-z0-9+.-]*:/i.test(db) && !/^[a-z]:[\\/]/i.test(db)) {
    // Only the scheme: the rest of a URL can hold credentials in more shapes than a mask can catch.
    const scheme = db.slice(0, db.indexOf(':'));
    throw new Error(`--db ${scheme}:…: not a postgres:// URL or a SQLite file path (for a file whose name has a colon, write ./${scheme}:…)`);
  }
  const file = resolve(db);
  if (!opts.create && !existsSync(file)) throw new Error(`no SQLite database at ${file}`);
  if (opts.create) mkdirSync(dirname(file), { recursive: true });
  // A second process on the app's file: wait for its write locks instead of failing at once.
  kysely = new Kysely({ dialect: new SqliteDialect({ database: nodeSqlite(new DatabaseSync(file, { timeout: 5000 })) }) });
  return { storage: kyselyStorage(kysely, { ...storageOpts, dialect: 'sqlite' }), close: () => kysely.destroy() };
}
