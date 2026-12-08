import { newId, nextSeq, type OutboxRow, type Storage } from './storage.js';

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

  constructor(opts: OutboxOptions) {
    this.#o = { backoffMs: DEFAULT_BACKOFF_MS, maxAttempts: 20, now: Date.now, log: console, ...opts };
  }

  enqueue(kind: OutboxRow['kind'], key: string, payload: unknown, refId: string | null = null): OutboxRow {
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

  parked(): OutboxRow[] {
    return this.#o.storage.find('tskit_outbox', { status: 'parked' }, { orderBy: 'seq' });
  }

  pending(): OutboxRow[] {
    return this.#o.storage.find('tskit_outbox', { status: 'pending' }, { orderBy: 'seq' });
  }

  async #deliver(row: OutboxRow): Promise<void> {
    const { storage, now } = this.#o;
    try {
      const response = await this.#o.send(row);
      storage.transaction(() => {
        storage.update('tskit_outbox', row.id, {
          status: 'done',
          attempts: row.attempts + 1,
          lastError: null,
          deliveredAt: new Date(now()).toISOString(),
        });
        this.#o.onDelivered?.(row, response);
      });
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      const attempts = row.attempts + 1;
      const park = !isRetryable(e) || attempts >= this.#o.maxAttempts;
      storage.transaction(() => {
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
        for (let rows = this.due(); rows.length; rows = this.due()) {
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
   * Fire-and-forget drain, deferred to a microtask so rows enqueued inside a synchronous app
   * transaction are only read (and sent) after it commits.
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
