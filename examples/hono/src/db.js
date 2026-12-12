// The app's SQLite database: one node:sqlite connection, shared by Drizzle and tskit's storage.
//
// Drizzle's sqlite-proxy driver runs every query through `exec` below. One connection means one
// transaction at a time: a transaction holds the connection until it ends, and other queries wait
// for it (`lock`), so they never run inside someone else's transaction.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { sqlStorage } from '@tskit/core';
import { drizzle } from 'drizzle-orm/sqlite-proxy';

import { CREATE_TABLES } from './schema.js';

const ENDED = "this transaction has ended: its handle can't be used after the transaction or a tskit hook call returns";

/** A FIFO mutex; `signal` gives up waiting. */
function mutex() {
  let tail = Promise.resolve();
  return async (fn, signal) => {
    signal?.throwIfAborted();
    const prev = tail;
    let release;
    tail = new Promise((r) => (release = r));
    try {
      if (signal) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          prev.then(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      } else await prev;
    } catch (e) {
      // Gave up waiting: hand the connection on once the holder is done.
      prev.then(release);
      throw e;
    }
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

/**
 * `{ db, storage, close }`: `db` is Drizzle on `file`; `db.transaction(fn)` runs `fn(tx)` in
 * `BEGIN IMMEDIATE` on the connection; `storage` is tskit's (`sqlStorage`), joining `tx` when a
 * tskit call gets `{ tx }`.
 */
export function openDb(file) {
  mkdirSync(dirname(file), { recursive: true });
  const conn = new DatabaseSync(file, { timeout: 5000 });
  conn.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  conn.exec(CREATE_TABLES);
  const lock = mutex();

  /** Drizzle's proxy contract: rows as arrays of values; `get` the first row; `run` none. */
  const exec = (sql, params, method) => {
    const stmt = conn.prepare(sql);
    if (method === 'run') {
      stmt.run(...params);
      return { rows: [] };
    }
    stmt.setReturnArrays(true);
    return { rows: method === 'get' ? stmt.get(...params) : stmt.all(...params) };
  };
  /** tskit's executor contract: rows as objects, [] for statements without a result. */
  const query = (sql, params) => {
    const stmt = conn.prepare(sql);
    if (stmt.columns().length > 0) return stmt.all(...params);
    stmt.run(...params);
    return [];
  };

  /** Transaction handles (Drizzle instances) and their state; `library`: tskit started the transaction. */
  const handles = new WeakMap();
  const ended = (h) => {
    const state = handles.get(h);
    return !state || state.ended || Boolean(state.parent?.ended);
  };
  const handle = (library, parent) => {
    const state = { ended: false, library, parent };
    const h = drizzle(async (sql, params, method) => {
      if (ended(h)) throw new Error(ENDED);
      return exec(sql, params, method);
    });
    handles.set(h, state);
    return { h, end: () => void (state.ended = true) };
  };

  async function transaction(fn, { signal, library = false } = {}) {
    return lock(async () => {
      const { h, end } = handle(library);
      conn.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(h);
        conn.exec('COMMIT');
        return result;
      } catch (e) {
        if (conn.isTransaction) conn.exec('ROLLBACK');
        throw e;
      } finally {
        end();
      }
    }, signal);
  }

  const db = drizzle((sql, params, method) => lock(async () => exec(sql, params, method)));
  // Drizzle's own transaction would send BEGIN and COMMIT through the lock as separate queries,
  // letting other requests' queries in between: this one holds the connection throughout.
  db.transaction = (fn) => transaction(fn);

  const storage = sqlStorage({
    dialect: 'sqlite',
    multipleConnections: false,
    async query(sql, params, { tx, signal } = {}) {
      if (!tx) return lock(async () => query(sql, params), signal);
      if (ended(tx)) throw new Error(ENDED);
      return query(sql, params);
    },
    transaction: (fn, { signal } = {}) => transaction(fn, { signal, library: true }),
    isTransaction: (h) => handles.has(h),
    isRetryable: () => false,
    // Each tskit hook call inside tskit's own transaction gets a handle that ends with the call.
    scopeHandle(h) {
      const state = handles.get(h);
      if (!state?.library) return { handle: h, end: () => {} };
      const { h: scoped, end } = handle(true, state);
      return { handle: scoped, end };
    },
  });

  return { db, storage, close: () => conn.close() };
}
