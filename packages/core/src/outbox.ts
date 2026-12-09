import { randomUUID } from 'node:crypto';

import { nextSeq } from './r3/seq.js';
import { newId, type OutboxRow, type Storage, type StorageTx, withTimeout } from './storage.js';

export const DEFAULT_BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 600_000];
/** The Coop client's request timeout: a lease must outlast a send. */
export const COOP_CLIENT_TIMEOUT_MS = 20_000;

export interface ScheduleJob {
  key: string;
  runAt: number;
}

export interface OutboxOptions {
  storage: Storage;
  send: (row: OutboxRow) => Promise<unknown>;
  /** Bookkeeping in the transaction that records the delivery; may return a callback for after commit. */
  onDelivered?: (tx: StorageTx, row: OutboxRow, response: unknown) => Promise<void | (() => void)>;
  onParked?: (tx: StorageTx, row: OutboxRow, error: Error) => Promise<void | (() => void)>;
  /** Poller interval, default 1000. `false`: manual, no timers and no after-commit kick. */
  intervalMs?: number | false;
  /** Rows claimed per transaction. Default 20. */
  batch?: number;
  /** How long a claim holds a row. Default 60 000; at least twice the Coop client timeout. */
  leaseMs?: number;
  /** Delay after the n-th failed attempt; the last entry repeats. */
  backoffMs?: number[];
  /** Retryable failures park after this many attempts. Default 20. */
  maxAttempts?: number;
  /** Queue mode: a key has work due at `runAt`. Errors are logged; the sweep covers lost jobs. */
  schedule?: (job: ScheduleJob, opts: { tx?: unknown }) => Promise<void>;
  /** Poller interval in queue mode. Default 60 000. */
  sweepMs?: number;
  now?: () => number;
  log?: Pick<Console, 'warn' | 'error'>;
  /** Barriers for multi-instance tests. */
  testHooks?: { afterClaimRead?: (rows: OutboxRow[]) => unknown; beforeRecord?: (row: OutboxRow) => unknown };
}

export function backoffDelay(attempts: number, schedule: number[] = DEFAULT_BACKOFF_MS): number {
  return schedule[Math.min(Math.max(attempts, 1), schedule.length) - 1]!;
}

/** Errors are retryable unless they say otherwise (network failures, 429, 5xx are). */
export const isRetryable = (e: unknown): boolean => (e as { retryable?: boolean })?.retryable !== false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Durable delivery to Coop. Rows are written in the transaction that created them, claimed with
 * a lease, sent outside any transaction, and recorded under a fence on the claim. Non-retryable
 * errors (4xx) park the row with the error, for `tskit doctor` to show.
 */
export class Outbox {
  readonly #o: OutboxOptions & Required<Pick<OutboxOptions, 'batch' | 'leaseMs' | 'backoffMs' | 'maxAttempts' | 'now' | 'log' | 'sweepMs'>>;
  #running: Promise<void> | null = null;
  #again = false;
  #closing = false;
  #timer: NodeJS.Timeout | undefined;

  constructor(opts: OutboxOptions) {
    // Options passed as `undefined` (TrustSafety forwards its own optional ones) keep the defaults.
    const given = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as OutboxOptions;
    this.#o = { batch: 20, leaseMs: 60_000, backoffMs: DEFAULT_BACKOFF_MS, maxAttempts: 20, now: Date.now, log: console, sweepMs: 60_000, ...given };
    if (!(this.#o.leaseMs >= 2 * COOP_CLIENT_TIMEOUT_MS)) {
      throw new RangeError(`outbox leaseMs must be at least ${2 * COOP_CLIENT_TIMEOUT_MS} (twice the Coop client timeout), got ${this.#o.leaseMs}`);
    }
  }

  get maxAttempts(): number {
    return this.#o.maxAttempts;
  }

  get #manual(): boolean {
    return this.#o.intervalMs === false;
  }

  /** Inserts a row in `t`. */
  async enqueue(t: StorageTx, kind: OutboxRow['kind'], orderKey: string, payload: unknown, refId: string | null = null, opts: { byEffect?: boolean } = {}): Promise<OutboxRow> {
    const now = this.#o.now();
    const row: Omit<OutboxRow, 'pos'> = {
      id: newId('ob'),
      seq: nextSeq(),
      kind,
      orderKey,
      refId,
      payload,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
      leaseUntil: 0,
      claimToken: null,
      lastError: null,
      createdAt: new Date(now).toISOString(),
      deliveredAt: null,
      byEffect: opts.byEffect ?? false,
    };
    await t.insert('outbox', row);
    return (await t.get('outbox', row.id))!;
  }

  /**
   * Queue mode, in a joined transaction: enqueue the job in the app's transaction, in a savepoint
   * so that a failing enqueue can't abort it. Errors (and on one connection, a wait past
   * `waitMs`) are logged; the sweep delivers the row.
   */
  async scheduleIn(t: StorageTx, row: OutboxRow): Promise<void> {
    const schedule = this.#o.schedule;
    if (!schedule) return;
    const { storage } = this.#o;
    const p = t.savepoint(() => schedule({ key: row.orderKey, runAt: row.nextAttemptAt }, { tx: t.handle }));
    p.catch(() => {});
    try {
      await (storage.multipleConnections ? p : withTimeout(p, storage.waitMs, () => new Error(`schedule() did not finish in ${storage.waitMs} ms`)));
    } catch (e) {
      this.#o.log.warn(`[tskit outbox] schedule failed for ${row.orderKey}; the sweep will deliver it: ${(e as Error).message}`);
    }
  }

  /** After a library-owned commit: schedule the job, or kick the poller. */
  committed(rows: { orderKey: string; nextAttemptAt: number }[]): void {
    const schedule = this.#o.schedule;
    if (!schedule) {
      if (!this.#manual) this.kick();
      return;
    }
    for (const row of rows) {
      schedule({ key: row.orderKey, runAt: row.nextAttemptAt }, {}).catch((e) =>
        this.#o.log.warn(`[tskit outbox] schedule failed for ${row.orderKey}; the sweep will deliver it: ${(e as Error).message}`),
      );
    }
  }

  parked(t?: StorageTx): Promise<OutboxRow[]> {
    return (t ?? this.#o.storage).find('outbox', { status: 'parked' }, { orderBy: 'pos' });
  }

  pending(t?: StorageTx): Promise<OutboxRow[]> {
    return (t ?? this.#o.storage).find('outbox', { status: 'pending' }, { orderBy: 'pos' });
  }

  /** Claims due heads (of `key` only, when given). An idle poll takes no lock. */
  async #claim(key?: string): Promise<OutboxRow[]> {
    const { storage, now: clock, batch, leaseMs } = this.#o;
    const now = clock();
    if (!(await storage.dueOutboxHeads(now, 1, key)).length) return [];
    const token = randomUUID();
    return storage.transaction(async (t) => {
      await t.lock('outbox', '');
      const heads = await t.dueOutboxHeads(now, batch, key);
      await this.#o.testHooks?.afterClaimRead?.(heads);
      const claimed: OutboxRow[] = [];
      for (const h of heads) {
        const fence = { id: h.id, status: 'pending', claimToken: h.claimToken, attempts: h.attempts, nextAttemptAt: { lte: now }, leaseUntil: { lt: now } } as const;
        const patch = { claimToken: token, leaseUntil: now + leaseMs, attempts: h.attempts + 1 };
        if ((await t.update('outbox', fence, patch)).length) claimed.push({ ...h, ...patch });
      }
      return claimed;
    });
  }

  /** Gives claimed rows that weren't sent back. */
  async #release(rows: OutboxRow[]): Promise<void> {
    for (const r of rows) {
      await this.#o.storage
        .update('outbox', { id: r.id, claimToken: r.claimToken! }, { claimToken: null, leaseUntil: 0, attempts: r.attempts - 1 })
        .catch((e) => this.#o.log.warn(`[tskit outbox] could not release ${r.id}; it is sent after its lease: ${(e as Error).message}`));
    }
  }

  async #deliver(row: OutboxRow): Promise<void> {
    let response: unknown;
    let failure: Error | null = null;
    try {
      response = await this.#o.send(row);
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    }
    await this.#o.testHooks?.beforeRecord?.(row);
    await this.#record(row, response, failure);
  }

  /** Records a send's outcome, fenced by the claim. A failed record is retried until the lease ends. */
  async #record(row: OutboxRow, response: unknown, failure: Error | null): Promise<void> {
    const { storage, now, log } = this.#o;
    const park = failure !== null && (!isRetryable(failure) || row.attempts >= this.#o.maxAttempts);
    const at = now();
    const patch: Partial<OutboxRow> = failure
      ? { status: park ? 'parked' : 'pending', nextAttemptAt: at + backoffDelay(row.attempts, this.#o.backoffMs), lastError: failure.message.slice(0, 2000) }
      : { status: 'done', lastError: null, deliveredAt: new Date(at).toISOString() };
    const recorded = { ...row, ...patch, claimToken: null, leaseUntil: 0 };
    for (let wait = 100; ; wait = Math.min(wait * 2, 5_000)) {
      try {
        const after = await storage.transaction(async (t) => {
          if (!(await t.update('outbox', { id: row.id, claimToken: row.claimToken! }, { ...patch, claimToken: null, leaseUntil: 0 })).length) return 'lost' as const;
          if (!failure) return this.#o.onDelivered?.(t, recorded, response);
          if (park) return this.#o.onParked?.(t, recorded, failure);
        });
        if (after === 'lost') {
          log.warn(`[tskit outbox] ${row.kind} ${row.orderKey}: claim lost (its lease ended); another delivery owns the row`);
          return;
        }
        after?.();
        if (failure) log.warn(`[tskit outbox] ${row.kind} ${row.orderKey} ${park ? 'parked' : `retry #${row.attempts}`}: ${failure.message}`);
        if (failure && !park && this.#o.schedule) this.committed([recorded]);
        return;
      } catch (e) {
        if (now() + wait >= row.leaseUntil) {
          log.error(`[tskit outbox] could not record ${row.kind} ${row.orderKey}; it is sent again after its lease`, e);
          return;
        }
        await sleep(wait);
      }
    }
  }

  /** Delivers everything due, until `maxMs` is up. Concurrent calls share one run. Claimed rows not sent are released. */
  drain(opts: { maxMs?: number } = {}): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    const deadline = opts.maxMs === undefined ? Infinity : Date.now() + opts.maxMs;
    const run = async () => {
      do {
        this.#again = false;
        for (let rows = await this.#claim(); rows.length; rows = await this.#claim()) {
          if (!(await this.#sendAll(rows, deadline))) return;
        }
      } while (this.#again && !this.#closing && Date.now() < deadline);
    };
    this.#running = run().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  /** Sends claimed rows in order; false (after releasing the rest) once closing or past the deadline. */
  async #sendAll(rows: OutboxRow[], deadline: number): Promise<boolean> {
    for (const [i, row] of rows.entries()) {
      if (this.#closing || Date.now() >= deadline) {
        await this.#release(rows.slice(i));
        return false;
      }
      await this.#deliver(row);
    }
    return !this.#closing && Date.now() < deadline;
  }

  /** Claims and sends `key`'s due heads until none is due. Throws when the database is down. */
  async drainKey(key: string): Promise<void> {
    for (let rows = await this.#claim(key); rows.length; rows = await this.#claim(key)) {
      if (!(await this.#sendAll(rows, Infinity))) return;
    }
  }

  /** Fire-and-forget drain. */
  kick(): void {
    if (this.#closing) return;
    queueMicrotask(() => this.drain().catch((e) => this.#o.log.error('[tskit outbox] drain failed', e)));
  }

  /** Starts the poller (the sweep, in queue mode). Manual mode runs nothing. */
  start(): void {
    this.stop();
    if (this.#manual || this.#closing) return;
    this.#timer = setInterval(() => this.kick(), this.#o.schedule ? this.#o.sweepMs : (this.#o.intervalMs as number | undefined) ?? 1000);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  /** Stops the poller and releases claimed rows not sent yet. */
  async close(): Promise<void> {
    this.stop();
    this.#closing = true;
    await this.#running?.catch(() => {});
  }
}
