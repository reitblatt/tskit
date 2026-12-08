import { assertTimeout, newId, nextSeq, type OutboxRow, type Storage, StorageBusyError, whenIdleThen } from './storage.js';

export const DEFAULT_BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 600_000];

export interface OutboxOptions {
  storage: Storage;
  send: (row: OutboxRow) => Promise<unknown>;
  onDelivered?: (row: OutboxRow, response: unknown) => void;
  onParked?: (row: OutboxRow, error: Error) => void;
  /** Delay after the n-th failed attempt; the last entry repeats. */
  backoffMs?: number[];
  /** Retryable failures park after this many attempts. */
  maxAttempts?: number;
  now?: () => number;
  log?: Pick<Console, 'warn' | 'error'>;
  /** How long a read or write waits for an app transaction on the shared connection. Default 5000. */
  busyTimeoutMs?: number;
}

export function backoffDelay(attempts: number, schedule: number[] = DEFAULT_BACKOFF_MS): number {
  return schedule[Math.min(Math.max(attempts, 1), schedule.length) - 1]!;
}

/** Errors are retryable unless they say otherwise (network failures, 429, 5xx are). */
export const isRetryable = (e: unknown): boolean => (e as { retryable?: boolean })?.retryable !== false;

/**
 * Durable delivery to Coop. Rows are written before the call that created them returns;
 * delivery happens in the background with backoff. Non-retryable errors (4xx) park the
 * row with the error, for `tskit doctor` to show.
 */
export class Outbox {
  readonly #o: Required<Omit<OutboxOptions, 'onDelivered' | 'onParked'>> & Pick<OutboxOptions, 'onDelivered' | 'onParked'>;
  #running: Promise<void> | null = null;
  #again = false;
  #timer: NodeJS.Timeout | undefined;
  /** Rows handed to `send()` whose outcome isn't recorded yet. */
  readonly #sending = new Set<string>();

  constructor(opts: OutboxOptions) {
    // Options passed as `undefined` (TrustSafety forwards its own optional ones) keep the defaults.
    const given = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as OutboxOptions;
    this.#o = { backoffMs: DEFAULT_BACKOFF_MS, maxAttempts: 20, now: Date.now, log: console, busyTimeoutMs: 5_000, ...given };
    assertTimeout(this.#o.busyTimeoutMs, 'outbox busyTimeoutMs');
  }

  enqueue(kind: OutboxRow['kind'], key: string, payload: unknown, refId: string | null = null, opts: { byEffect?: boolean } = {}): OutboxRow {
    const now = this.#o.now();
    const row: OutboxRow = {
      id: newId('ob'),
      seq: nextSeq(),
      kind,
      key,
      refId,
      payload,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
      lastError: null,
      createdAt: new Date(now).toISOString(),
      deliveredAt: null,
      byEffect: opts.byEffect ?? false,
    };
    this.#o.storage.insert('tskit_outbox', row);
    return row;
  }

  /** Rows ready to send: due, and not behind an earlier pending row with the same key. */
  due(): OutboxRow[] {
    const now = this.#o.now();
    const pending = this.#o.storage.find('tskit_outbox', { status: 'pending' }, { orderBy: 'seq' });
    const blocked = new Set<string>();
    const ready: OutboxRow[] = [];
    for (const row of pending) {
      if (blocked.has(row.key)) continue;
      blocked.add(row.key);
      if (row.nextAttemptAt <= now) ready.push(row);
    }
    return ready;
  }

  async #due(): Promise<OutboxRow[]> {
    return whenIdleThen(this.#o.storage, () => this.due(), this.#o.busyTimeoutMs);
  }

  /**
   * Rows for `key` that Coop may already have, newest first: delivered, being sent now, or
   * attempted before. Coop can act on a row (run its rules) before the response is back. A row
   * parked before running out of attempts was rejected (a non-retryable 4xx): Coop doesn't have it.
   */
  sentRows(key: string): OutboxRow[] {
    return this.#o.storage
      .find('tskit_outbox', { key }, { orderBy: 'seq', desc: true })
      .filter((r) => {
        if (r.status === 'done' || this.#sending.has(r.id)) return true;
        if (r.status === 'parked') return r.attempts >= this.#o.maxAttempts;
        return r.attempts > 0;
      });
  }

  /** The newest of `sentRows(key)`. */
  lastSent(key: string): OutboxRow | undefined {
    return this.sentRows(key)[0];
  }

  /**
   * Records a send's outcome. The request already reached Coop, so this keeps waiting for an app
   * transaction to end rather than leave the row pending to be sent again.
   */
  async #record(fn: () => void): Promise<void> {
    for (;;) {
      try {
        return await whenIdleThen(this.#o.storage, () => this.#o.storage.transaction(fn), this.#o.busyTimeoutMs);
      } catch (e) {
        if (!(e instanceof StorageBusyError)) throw e;
        this.#o.log.warn(`[tskit outbox] still waiting to record a delivery: ${e.message}`);
      }
    }
  }

  parked(): OutboxRow[] {
    return this.#o.storage.find('tskit_outbox', { status: 'parked' }, { orderBy: 'seq' });
  }

  pending(): OutboxRow[] {
    return this.#o.storage.find('tskit_outbox', { status: 'pending' }, { orderBy: 'seq' });
  }

  async #deliver(row: OutboxRow): Promise<void> {
    const { storage, now } = this.#o;
    let response: unknown;
    let failure: Error | null = null;
    this.#sending.add(row.id);
    try {
      response = await this.#o.send(row);
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    }
    try {
      await this.#outcome(row, response, failure);
    } finally {
      this.#sending.delete(row.id);
    }
  }

  // Bookkeeping must not join (and roll back with) a transaction the app holds open across an await.
  async #outcome(row: OutboxRow, response: unknown, failure: Error | null): Promise<void> {
    const { storage, now } = this.#o;
    if (!failure) {
      await this.#record(() => {
        storage.update('tskit_outbox', row.id, {
          status: 'done',
          attempts: row.attempts + 1,
          lastError: null,
          deliveredAt: new Date(now()).toISOString(),
        });
        this.#o.onDelivered?.(row, response);
      });
    } else {
      const e = failure;
      const attempts = row.attempts + 1;
      const park = !isRetryable(e) || attempts >= this.#o.maxAttempts;
      await this.#record(() => {
        storage.update('tskit_outbox', row.id, {
          status: park ? 'parked' : 'pending',
          attempts,
          nextAttemptAt: now() + backoffDelay(attempts, this.#o.backoffMs),
          lastError: e.message.slice(0, 2000),
        });
        if (park) this.#o.onParked?.({ ...row, attempts }, e);
      });
      this.#o.log.warn(`[tskit outbox] ${row.kind} ${row.key} ${park ? 'parked' : `retry #${attempts}`}: ${e.message}`);
    }
  }

  /** Deliver everything currently due. Concurrent calls share one run. */
  drain(): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    const run = async () => {
      do {
        this.#again = false;
        // Rows written inside an open app transaction are only read once it has committed (or rolled back).
        for (let rows = await this.#due(); rows.length; rows = await this.#due()) {
          for (const row of rows) await this.#deliver(row);
        }
      } while (this.#again);
    };
    // Cleared in a later microtask, so a run that finishes synchronously can't leave a stale promise.
    this.#running = run().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  /**
   * Fire-and-forget drain. It reads rows only when no app transaction is open on the shared
   * connection, so a row enqueued inside one is sent after it commits, awaited or not.
   */
  kick(): void {
    queueMicrotask(() => this.drain().catch((e) => this.#o.log.error('[tskit outbox] drain failed', e)));
  }

  start(intervalMs = 1000): void {
    this.stop();
    this.#timer = setInterval(() => this.kick(), intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
  }
}
