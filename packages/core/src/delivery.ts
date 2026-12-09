import { type DeliveryTable, primaryKey, type Storage, type Tables } from './storage.js';

export const DEFAULT_BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 600_000];
/** The Coop client's request timeout: a claim must outlast a send. */
export const COOP_CLIENT_TIMEOUT_MS = 20_000;

/** Delay after the n-th failed attempt; the last step repeats. */
export function backoffDelay(attempts: number, schedule: number[] = DEFAULT_BACKOFF_MS): number {
  return schedule[Math.min(Math.max(attempts, 1), schedule.length) - 1]!;
}

export interface DeliveryConfig {
  /** Poller interval, default 1000. `false`: no timers (web processes, serverless: cron calls `ts.deliver()`). */
  intervalMs?: number | false;
  /** Sends in flight per instance, default 4. */
  concurrency?: number;
  /** Default [1s, 5s, 30s, 2m, 10m]; the last step repeats. */
  backoffMs?: number[];
  /** How long a claim holds a row, default 60 000; at least twice the 20 s Coop client timeout. */
  visibilityMs?: number;
}

export interface DeliveryTestHooks {
  /** Between picking a due row and claiming it. */
  afterPick?: (table: DeliveryTable, key: string) => unknown;
  /** After the send, before the claim is finished. */
  beforeFinish?: (table: DeliveryTable, key: string) => unknown;
}

export interface DeliveryOptions extends DeliveryConfig {
  storage: Storage;
  /** Sends a claimed row and records its outcome on the row. Throws when the send should be retried. */
  send: { [T in DeliveryTable]: (row: Tables[T]) => Promise<unknown> };
  now?: () => number;
  log?: Pick<Console, 'warn' | 'error'>;
  testHooks?: DeliveryTestHooks;
}

type Claimed = { table: DeliveryTable; key: string; row: Tables[DeliveryTable]; mine: number };

/** Reports first, then appeals, then items: a backlog of items never delays a user's report. */
const ORDER: readonly DeliveryTable[] = ['reports', 'appeals', 'items'];
/** setTimeout's longest delay; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Lost claims (another instance took the row) before waiting for the next tick. */
const PICKS = 3;

/**
 * Sends due items, reports and appeals (design-storage.md §3.3). One row is claimed per free send
 * slot with a conditional UPDATE that holds it for `visibilityMs`; the finish is conditional on
 * that claim, so a sender whose claim expired and was taken over changes nothing.
 */
export class Delivery {
  readonly #o: Required<Pick<DeliveryOptions, 'concurrency' | 'backoffMs' | 'visibilityMs' | 'now' | 'log'>> & DeliveryOptions;
  readonly #inflight = new Set<Promise<void>>();
  /** Claims under way (poller and `deliver()` calls): with `#inflight`, what `concurrency` bounds. */
  #claiming = 0;
  /** Waiters for a free slot: woken when a claim or a send ends. */
  #waiters: (() => void)[] = [];
  #filling: Promise<void> | null = null;
  /** Sends finished so far: a report held back by a sibling's claim is due again once one finishes. */
  #finished = 0;
  #timer: NodeJS.Timeout | undefined;
  #closing = false;

  constructor(opts: DeliveryOptions) {
    // Options passed as `undefined` keep the defaults.
    const given = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as DeliveryOptions;
    this.#o = { concurrency: 4, backoffMs: DEFAULT_BACKOFF_MS, visibilityMs: 60_000, now: Date.now, log: console, ...given };
    if (!(this.#o.visibilityMs >= 2 * COOP_CLIENT_TIMEOUT_MS)) {
      throw new RangeError(`delivery.visibilityMs must be at least ${2 * COOP_CLIENT_TIMEOUT_MS} (twice the Coop client timeout), got ${this.#o.visibilityMs}`);
    }
    if (!(Number.isInteger(this.#o.concurrency) && this.#o.concurrency >= 1)) throw new RangeError(`delivery.concurrency must be a positive integer, got ${this.#o.concurrency}`);
    if (!this.#o.backoffMs.length) throw new RangeError('delivery.backoffMs must not be empty');
  }

  /** Starts the poller, unless `intervalMs` is false. */
  start(): void {
    clearInterval(this.#timer);
    if (this.#o.intervalMs === false || this.#closing) return;
    this.#timer = setInterval(() => this.#fill(), this.#o.intervalMs ?? 1000);
    this.#timer.unref();
    this.#fill();
  }

  #busy(): number {
    return this.#inflight.size + this.#claiming;
  }

  #wake(): void {
    for (const w of this.#waiters.splice(0)) w();
  }

  /**
   * Claims the next due row in a slot of its own; undefined when none is due or `PICKS` claims
   * were lost. A claimed row keeps the slot until `#launch` moves it to `#inflight`.
   */
  async #claimNext(): Promise<Claimed | undefined> {
    this.#claiming++;
    let c: Claimed | undefined;
    try {
      c = await this.#pickAndClaim();
      return c;
    } finally {
      if (!c) {
        this.#claiming--;
        this.#wake();
      }
    }
  }

  async #pickAndClaim(): Promise<Claimed | undefined> {
    const { storage, now: clock, visibilityMs, testHooks } = this.#o;
    let lost = 0;
    for (const table of ORDER) {
      for (;;) {
        const now = clock();
        const key = await storage.pickDue(table, now);
        if (key === undefined) break;
        await testHooks?.afterPick?.(table, key);
        const mine = now + visibilityMs;
        const row = await storage.claim(table, key, now, mine);
        if (row) return { table, key, row, mine };
        if (++lost >= PICKS) return undefined;
      }
    }
    return undefined;
  }

  async #send(c: Claimed): Promise<void> {
    const { storage, now, log, backoffMs } = this.#o;
    let failure: Error | null = null;
    try {
      await (this.#o.send[c.table] as (row: Tables[DeliveryTable]) => Promise<unknown>)(c.row);
    } catch (e) {
      failure = e instanceof Error ? e : new Error(String(e));
    }
    await this.#o.testHooks?.beforeFinish?.(c.table, c.key);
    const patch = failure
      ? { claimedUntil: null, nextAttemptAt: now() + backoffDelay(c.row.attempts, backoffMs), lastError: failure.message.slice(0, 2000) }
      : { claimedUntil: null, attempts: 0 };
    try {
      const done = await storage.update(c.table, { [primaryKey(c.table)]: c.key, claimedUntil: c.mine } as never, patch);
      if (!done.length) log.warn(`[tskit delivery] ${c.table} ${c.key}: claim lost (it expired); another sender owns the row`);
    } catch (e) {
      log.error(`[tskit delivery] could not finish ${c.table} ${c.key}; it is sent again when its claim expires`, e);
    }
    if (failure) log.warn(`[tskit delivery] ${c.table} ${c.key} retry #${c.row.attempts}: ${failure.message}`);
  }

  #launch(c: Claimed, then?: () => void): Promise<void> {
    let p!: Promise<void>;
    p = Promise.resolve()
      .then(() => this.#send(c))
      .finally(() => {
        this.#inflight.delete(p);
        this.#finished++;
        this.#wake();
        then?.();
      });
    // The claim's slot passes to the send.
    this.#inflight.add(p);
    this.#claiming--;
    return p;
  }

  /** Poller: claims a row for each free slot, and again whenever a send finishes. */
  #fill(): void {
    if (this.#filling || this.#closing) return;
    this.#filling = (async () => {
      while (!this.#closing && this.#busy() < this.#o.concurrency) {
        const c = await this.#claimNext();
        if (!c) break;
        this.#launch(c, () => this.#fill());
      }
    })()
      .catch((e) => this.#o.log.error('[tskit delivery] poll failed', e))
      .finally(() => {
        this.#filling = null;
      });
  }

  /**
   * Sends until none is due, `limit` sends were started, or `maxMs` has passed; then stops
   * claiming and awaits in-flight sends. Returns the sends started per kind. Shares `concurrency`
   * with the poller and other `deliver()` calls in this process.
   */
  async deliver(opts: { limit?: number; maxMs?: number } = {}): Promise<{ items: number; reports: number; appeals: number }> {
    const limit = opts.limit ?? Infinity;
    const { now } = this.#o;
    const deadline = now() + (opts.maxMs ?? Infinity);
    const counts = { items: 0, reports: 0, appeals: 0 };
    const mine = new Set<Promise<void>>();
    let started = 0;
    while (!this.#closing && started < limit && now() < deadline) {
      if (this.#busy() >= this.#o.concurrency) {
        // The poller may keep winning freed slots: wait no longer than maxMs. The deadline is on
        // the delivery clock and the wait on a real timer; in production both are Date.now(), and
        // a test's fake clock only shifts how long the real wait is.
        if (!(await this.#freeSlot(deadline - now()))) break;
        continue;
      }
      const finishedBefore = this.#finished;
      const c = await this.#claimNext();
      if (!c) {
        // A send in flight can leave its row due again (an edit during the send), or hold back
        // another report on its target.
        if (mine.size) {
          await Promise.race(mine);
          continue;
        }
        // A send that finished during the pick may have let a held-back report go.
        if (this.#finished !== finishedBefore) continue;
        break;
      }
      started++;
      counts[c.table]++;
      const p = this.#launch(c);
      mine.add(p);
      void p.finally(() => mine.delete(p));
    }
    await Promise.all(mine);
    return counts;
  }

  /**
   * Resolves true when a slot may have freed, false after `ms`. Waits beyond what a timer can hold
   * (about 24.8 days) are unbounded: a send frees its slot long before.
   */
  #freeSlot(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const wake = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.#waiters.push(wake);
      if (ms <= MAX_TIMER_MS) {
        timer = setTimeout(() => {
          this.#waiters = this.#waiters.filter((w) => w !== wake);
          resolve(false);
        }, Math.max(0, ms));
      }
    });
  }

  /** No new claims; awaits in-flight sends and leaves their claims to expire. */
  async close(): Promise<void> {
    this.#closing = true;
    clearInterval(this.#timer);
    await this.#filling;
    await Promise.all(this.#inflight);
  }
}
