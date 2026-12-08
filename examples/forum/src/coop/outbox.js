// Transactional outbox for calls into Coop.
//
// Why: a report/appeal must not be lost if Coop is briefly down, and the user
// action (e.g. "Report") must not fail or hang because of Coop. We write the
// payload to SQLite in the same transaction as the report row, then deliver
// asynchronously with backoff.
//
// Caveat (Coop gap): POST /report has no idempotency key; Coop always mints a
// fresh reportId. If Coop accepted a report but we didn't see the response
// (timeout), the retry creates a *second* report in Coop. Coop merges reports
// on the same item into one job, so the moderator sees a duplicated report
// history entry rather than a second job.

import { now } from '../db.js';
import { CoopError } from './client.js';

const MAX_ATTEMPTS = 10;
const backoffMs = (attempts) => Math.min(1000 * 2 ** attempts, 5 * 60_000);

export function makeOutbox({ db, coop, log = console }) {
  const insert = db.prepare(
    `INSERT INTO coop_outbox (kind, ref_id, payload, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const due = db.prepare(
    `SELECT * FROM coop_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT 20`,
  );
  const markDone = db.prepare(`UPDATE coop_outbox SET status = 'done', attempts = attempts + 1, last_error = NULL WHERE id = ?`);
  const markRetry = db.prepare(
    `UPDATE coop_outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, status = ? WHERE id = ?`,
  );

  const onSuccess = {
    report: (row, res) =>
      db
        .prepare(`UPDATE reports SET status = 'submitted', coop_report_id = ? WHERE id = ? AND status = 'pending'`)
        .run(res?.reportId ?? null, row.ref_id),
    appeal: (row) => db.prepare(`UPDATE appeals SET status = 'submitted' WHERE id = ? AND status = 'pending'`).run(row.ref_id),
    item: () => {},
  };
  const onDead = {
    report: (row) => db.prepare(`UPDATE reports SET status = 'failed' WHERE id = ?`).run(row.ref_id),
    appeal: (row) => db.prepare(`UPDATE appeals SET status = 'failed' WHERE id = ?`).run(row.ref_id),
    item: () => {},
  };
  const send = {
    item: (p) => coop.submitItems(p.items),
    report: (p) => coop.submitReport(p),
    appeal: (p) => coop.submitAppeal(p),
  };

  let running = false;
  let timer;

  async function deliver(row) {
    try {
      const res = await send[row.kind](JSON.parse(row.payload));
      markDone.run(row.id);
      onSuccess[row.kind](row, res);
    } catch (e) {
      const retryable = !(e instanceof CoopError) || e.retryable;
      const attempts = row.attempts + 1;
      const dead = !retryable || attempts >= MAX_ATTEMPTS;
      markRetry.run(new Date(Date.now() + backoffMs(attempts)).toISOString(), String(e.message).slice(0, 2000), dead ? 'dead' : 'pending', row.id);
      if (dead) onDead[row.kind](row);
      log.warn(`[coop-outbox] ${row.kind} #${row.id} ${dead ? 'FAILED permanently' : 'will retry'}: ${e.message}`);
    }
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const rows = due.all(now());
        if (!rows.length) break;
        for (const row of rows) await deliver(row);
      }
    } finally {
      running = false;
    }
  }

  return {
    /** Must be called inside the caller's DB transaction. */
    enqueue(kind, refId, payload) {
      insert.run(kind, refId, JSON.stringify(payload), now(), now());
    },
    /** Deliver now (fire-and-forget) instead of waiting for the next tick. */
    kick() {
      drain().catch((e) => log.error('[coop-outbox] drain failed', e));
    },
    start(intervalMs = 1000) {
      timer = setInterval(() => this.kick(), intervalMs);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
    },
    drain,
  };
}
