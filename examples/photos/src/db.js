import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { nodeSqlite } from '@tskit/kysely';
import { Kysely, SqliteDialect, sql } from 'kysely';

/** One Kysely instance on one file, for the whole process (tskit shares it). */
export async function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = new DatabaseSync(path.join(dataDir, 'photos.sqlite'));
  file.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const db = new Kysely({ dialect: new SqliteDialect({ database: nodeSqlite(file) }) });
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',          -- active | suspended
      created_at TEXT NOT NULL
    )`.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id),
      file TEXT,                                       -- null once the owner deletes it
      mime TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      -- published | held (visible to owner only) | blocked (upload gate) | removed | deleted (by owner)
      status TEXT NOT NULL,
      gate TEXT,                                       -- upload check result (JSON)
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`.execute(db);
  return db;
}

export const now = () => new Date().toISOString();
export const newId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
