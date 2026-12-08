// [glue] Durable outbox for app -> Coop calls. Uploads must not fail because Coop is slow or down,
// and Coop has no idempotency key on /items/async (re-sending the same item id just re-runs the
// rules, which re-fires actions), so we send each row at most once on success and retry with
// backoff on network/5xx errors. 4xx errors are parked (logged, not retried).
import { now } from '../db.js';

const BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 600_000];

export class CoopOutbox {
  constructor({ db, coop, log = console }) {
    this.db = db;
    this.coop = coop;
    this.log = log;
    this.timer = null;
    this.running = false;
  }

  enqueue(kind, body) {
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO coop_outbox (kind, body, next_attempt_at, created_at) VALUES (?, ?, ?, ?)')
      .run(kind, JSON.stringify(body), now(), now());
    // Kick immediately so the common case has no added latency.
    setImmediate(() => this.flush().catch((e) => this.log.error('[outbox]', e)));
    return Number(lastInsertRowid);
  }

  start(intervalMs = 2_000) {
    this.timer = setInterval(() => this.flush().catch((e) => this.log.error('[outbox]', e)), intervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  async flush() {
    if (this.running) return;
    this.running = true;
    try {
      const rows = this.db
        .prepare(`SELECT * FROM coop_outbox WHERE sent_at IS NULL AND attempts < ? AND next_attempt_at <= ? ORDER BY id LIMIT 20`)
        .all(BACKOFF_MS.length + 1, now());
      for (const row of rows) await this.#send(row);
    } finally {
      this.running = false;
    }
  }

  async #send(row) {
    const body = JSON.parse(row.body);
    const t0 = Date.now();
    try {
      if (row.kind === 'item') await this.coop.submitItems([body]);
      else if (row.kind === 'report') await this.coop.submitReport(body);
      else if (row.kind === 'appeal') await this.coop.submitAppeal(body);
      else throw new Error(`unknown outbox kind ${row.kind}`);
      this.db.prepare('UPDATE coop_outbox SET sent_at = ?, attempts = attempts + 1 WHERE id = ?').run(now(), row.id);
      this.log.info?.(`[outbox] ${row.kind} ${body.id ?? body.appealId ?? body.reportedItem?.id ?? ''} sent in ${Date.now() - t0}ms`);
    } catch (e) {
      const attempts = row.attempts + 1;
      const giveUp = !e.retryable || attempts > BACKOFF_MS.length;
      const next = new Date(Date.now() + (BACKOFF_MS[attempts - 1] ?? 0)).toISOString();
      this.db
        .prepare('UPDATE coop_outbox SET attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?')
        .run(giveUp ? 99 : attempts, e.message, next, row.id);
      this.log.error(`[outbox] ${row.kind} #${row.id} failed (${giveUp ? 'giving up' : 'will retry'}): ${e.message}`);
    }
  }
}
