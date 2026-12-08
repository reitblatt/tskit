import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'photos.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',          -- active | suspended
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id),
      file TEXT,                                       -- null once the owner deletes it
      mime TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      -- published | held (visible to owner only) | blocked (pre-publish hash match)
      -- | removed (taken down after publish/hold) | deleted (by owner)
      status TEXT NOT NULL,
      status_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      human_decided_at TEXT,                           -- last moderator decision; automation can't override it
      last_enforcement TEXT,                           -- JSON {actionId, policies} needed to file an appeal
      banked_at TEXT,
      hma_check_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      photo_id TEXT,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS moderation_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT UNIQUE NOT NULL,
      photo_id TEXT,
      source TEXT NOT NULL,                            -- hma-sync | coop-action | coop-ignore | coop-appeal
      effect TEXT,
      outcome TEXT,                                    -- applied | noop:<why>
      payload TEXT,
      received_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coop_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,                              -- item | report | appeal
      body TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS appeals (
      id TEXT PRIMARY KEY,
      photo_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      reason TEXT,
      status TEXT NOT NULL,                            -- pending | accepted | rejected
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      photo_id TEXT NOT NULL,
      reporter_id TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

export const now = () => new Date().toISOString();
export const newId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
