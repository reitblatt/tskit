import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      bio TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      suspended_at TEXT,
      suspension_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      author_id TEXT NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      edited_at TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      deleted_at TEXT,          -- deleted by its author
      removed_at TEXT,          -- removed by moderation
      removal_id TEXT           -- moderation_actions.id that removed it
    );
    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL REFERENCES posts(id),
      author_id TEXT NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      edited_at TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      deleted_at TEXT,
      removed_at TEXT,
      removal_id TEXT
    );

    -- A user report. One open report per (reporter, target).
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      reporter_id TEXT NOT NULL REFERENCES users(id),
      target_kind TEXT NOT NULL CHECK (target_kind IN ('post','comment','user')),
      target_id TEXT NOT NULL,
      target_version INTEGER,
      policy_key TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', -- pending -> submitted -> resolved | failed
      coop_report_id TEXT,
      resolution TEXT,           -- 'actioned' | 'no_violation'
      resolved_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS reports_one_open
      ON reports(reporter_id, target_kind, target_id) WHERE status IN ('pending','submitted');

    -- Every moderation action the app applied because Coop told it to.
    CREATE TABLE IF NOT EXISTS moderation_actions (
      id TEXT PRIMARY KEY,
      effect TEXT NOT NULL,             -- remove-content | suspend-user | warn-user
      coop_action_id TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      subject_user_id TEXT,             -- whose content/account it was
      policies_json TEXT NOT NULL DEFAULT '[]',
      decision_reason TEXT,
      actor_email TEXT,
      created_at TEXT NOT NULL,
      reversed_at TEXT,
      webhook_event_id TEXT
    );

    CREATE TABLE IF NOT EXISTS appeals (
      id TEXT PRIMARY KEY,
      moderation_action_id TEXT NOT NULL REFERENCES moderation_actions(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', -- pending -> submitted -> accepted | rejected | failed
      decided_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS appeals_one_per_action ON appeals(moderation_action_id);

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      link TEXT,
      created_at TEXT NOT NULL,
      read_at TEXT
    );

    -- Outbound calls to Coop, retried until they succeed (transactional outbox).
    CREATE TABLE IF NOT EXISTS coop_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,           -- item | report | appeal
      ref_id TEXT,                  -- reports.id / appeals.id / item id
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', -- pending | done | dead
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL
    );

    -- Inbound webhooks from Coop. Coop sends no delivery id or timestamp, so
    -- duplicates are detected by body hash within a short window (see webhooks.js).
    CREATE TABLE IF NOT EXISTS webhook_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,           -- action:<effect> | ignore | appeal
      body_hash TEXT NOT NULL,
      body TEXT NOT NULL,
      signature TEXT,
      received_at TEXT NOT NULL,
      processed_at TEXT,
      outcome TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS webhook_events_hash ON webhook_events(body_hash, received_at);
  `);
  return db;
}

export const now = () => new Date().toISOString();

// IDs must be globally unique and never reused: Coop keeps item history
// forever, so an autoincrement id reused after a local DB reset would attach
// new content to an old item's history, strikes and decisions in Coop.
export const newId = (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`;

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
