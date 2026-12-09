import { schemaOf } from './migrations.js';
import {
  type Cond,
  ConnectionTimeoutError,
  type DeliveryTable,
  type FindOptions,
  primaryKey,
  type Storage,
  type StorageOps,
  type StorageTx,
  type TableName,
  type Tables,
  type Where,
  withTimeout,
} from './storage.js';

type Row = Record<string, unknown>;
type Data = { tables: Record<string, Map<string, Row>> };

/** Unique indexes, enforced as in SQL: a key with a `null` (or a row outside `where`) never conflicts. */
const UNIQUE: Partial<Record<TableName, { columns: string[]; where?: (r: Row) => boolean }[]>> = {
  reports: [{ columns: ['reporter', 'target'], where: (r) => r.status === 'pending' || r.status === 'submitted' }],
  appeals: [{ columns: ['enforcementId'] }],
};

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k];
    if (cond === null) return v == null;
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      const c = cond as Exclude<Cond<never>, null>;
      if (v == null) return false;
      if ('notNull' in c) return true;
      if ('in' in c) return (c.in as readonly unknown[]).includes(v);
      if ('lt' in c) return (v as number) < (c.lt as number);
      if ('lte' in c) return (v as number) <= (c.lte as number);
      if ('gt' in c) return (v as number) > (c.gt as number);
      if ('gte' in c) return (v as number) >= (c.gte as number);
    }
    return v === cond;
  });
}

/**
 * In-process storage for behaviour tests and prototypes. Each transaction works on a copy of the
 * tables, swapped in on commit, under one async mutex; statements outside a transaction take it
 * too. A wait for it rejects after `waitMs`. It can't show races.
 */
export function memoryStorage(opts: { waitMs?: number } = {}): Storage {
  const waitMs = opts.waitMs ?? 5_000;
  const schema = schemaOf();
  const fresh = (): Data => ({ tables: Object.fromEntries([...schema.keys()].map((t) => [t, new Map<string, Row>()])) });
  /** Column defaults, as the migrations declare them. */
  const DEFAULTS: Record<string, Row> = {
    items: { sentVersion: null, sentSeq: null, queuedGen: 0, doneGen: 0, rejectedAt: null, nextAttemptAt: 0, claimedUntil: null, attempts: 0, lastError: null },
  };
  const isDue: Record<DeliveryTable, (r: Row) => boolean> = {
    items: (r) => (r.queuedGen as number) > (r.doneGen as number),
    reports: (r) => r.status === 'pending',
    appeals: (r) => r.status === 'pending',
  };
  // One send per report target at a time (see sql-storage.ts).
  const siblingClaimed = (t: DeliveryTable, r: Row, now: number, reports: Map<string, Row>) =>
    t === 'reports' && [...reports.values()].some((o) => o !== r && o.target === r.target && o.claimedUntil != null && (o.claimedUntil as number) > now);
  const claimable = (t: DeliveryTable, r: Row, now: number, reports: Map<string, Row>) =>
    isDue[t](r) && (r.nextAttemptAt as number) <= now && (r.claimedUntil == null || (r.claimedUntil as number) <= now) && !siblingClaimed(t, r, now, reports);
  let data = fresh();
  const clone = <T>(v: T): T => structuredClone(v);
  const handles = new WeakSet<object>();

  let lock: Promise<void> = Promise.resolve();
  /** Waits for the mutex; returns its release. */
  async function acquire(): Promise<() => void> {
    let release!: () => void;
    const prev = lock;
    const mine = new Promise<void>((r) => (release = r));
    lock = prev.then(() => mine);
    let timedOut = false;
    try {
      await withTimeout(prev, waitMs, () => {
        timedOut = true;
        return new ConnectionTimeoutError(`a transaction holds the only database connection (waited ${waitMs} ms)`);
      });
    } catch (e) {
      // Pass the turn on once it comes, so later waiters aren't stuck behind this one.
      if (timedOut) void prev.then(release);
      throw e;
    }
    return release;
  }

  function ops(get: () => Data): StorageOps {
    const table = (t: TableName) => get().tables[t]!;
    return {
      async insert(t, row, o) {
        const r = { ...DEFAULTS[t], ...(clone(row) as unknown as Row) };
        for (const [k, v] of Object.entries(r)) if (v === undefined) r[k] = null;
        const key = r[primaryKey(t)] as string;
        const conflict =
          table(t).has(key) ||
          (UNIQUE[t] ?? []).some(
            ({ columns, where }) =>
              (!where || where(r)) &&
              columns.every((c) => r[c] != null) &&
              [...table(t).values()].some((x) => (!where || where(x)) && columns.every((c) => x[c] === r[c])),
          );
        if (conflict) {
          if (o?.onConflict === 'nothing') return false;
          throw new Error(`${t}: duplicate key for ${String(r.id)}`);
        }
        table(t).set(key, r);
        return true;
      },
      async get(t, id) {
        const row = table(t).get(id);
        return row ? (clone(row) as never) : undefined;
      },
      async find<T extends TableName>(t: T, where: Where<Tables[T]>, o: FindOptions<Tables[T]> = {}) {
        let rows = [...table(t).values()].filter((r) => matches(r, where as Row));
        if (o.orderBy) {
          const k = o.orderBy;
          const dir = o.desc ? -1 : 1;
          rows.sort((a, b) => ((a[k] as number) < (b[k] as number) ? -dir : (a[k] as number) > (b[k] as number) ? dir : 0));
        }
        if (o.limit !== undefined) rows = rows.slice(0, o.limit);
        if (o.columns?.length) rows = rows.map((r) => Object.fromEntries(o.columns!.map((c) => [c, r[c]])));
        return rows.map((r) => clone(r) as unknown as Tables[T]);
      },
      async count(t, where) {
        return [...table(t).values()].filter((r) => matches(r, where as Row)).length;
      },
      async update(t, where, patch) {
        if (!Object.keys(where).length) throw new Error(`update ${t}: empty where`);
        const ids: string[] = [];
        for (const r of table(t).values()) {
          if (!matches(r, where as Row)) continue;
          for (const [k, v] of Object.entries(clone(patch) as Row)) if (v !== undefined) r[k] = v;
          ids.push(r[primaryKey(t)] as string);
        }
        return ids;
      },
      async delete(t, where, o) {
        const limit = o?.limit ?? 1000;
        let n = 0;
        for (const [id, r] of table(t)) {
          if (n >= limit) break;
          if (matches(r, where as Row)) {
            table(t).delete(id);
            n++;
          }
        }
        return n;
      },
      async pickDue(t, now) {
        const due = [...table(t).values()].filter((r) => claimable(t, r, now, table('reports')));
        due.sort((a, b) => (a.nextAttemptAt as number) - (b.nextAttemptAt as number));
        return due[0] ? (due[0][primaryKey(t)] as string) : undefined;
      },
      async claim(t, key, now, until) {
        const r = table(t).get(key);
        if (!r || !claimable(t, r, now, table('reports'))) return undefined;
        r.claimedUntil = until;
        r.attempts = (r.attempts as number) + 1;
        return clone(r) as never;
      },
      async enqueueItem(ref, now) {
        const updatedAt = new Date(now).toISOString();
        const r = table('items').get(ref);
        if (!r) {
          table('items').set(ref, { ...DEFAULTS.items, ref, queuedGen: 1, nextAttemptAt: now, updatedAt });
          return;
        }
        const pending = (r.queuedGen as number) > (r.doneGen as number);
        Object.assign(r, { queuedGen: (r.queuedGen as number) + 1, rejectedAt: null, updatedAt });
        if (!pending) Object.assign(r, { nextAttemptAt: now, attempts: 0 });
      },
      async recordItem(ref, rec) {
        let r = table('items').get(ref);
        if (!r) table('items').set(ref, (r = { ...DEFAULTS.items, ref }));
        r.updatedAt = new Date().toISOString();
        if (rec.version) {
          if (r.sentVersion !== rec.version.hash) r.sentSeq = rec.version.seq;
          r.sentVersion = rec.version.hash;
        }
        if (rec.doneGen !== undefined) r.doneGen = Math.max(r.doneGen as number, rec.doneGen);
        if (rec.lastError !== undefined) r.lastError = rec.lastError;
        if (rec.rejectedAt !== undefined) r.rejectedAt = rec.rejectedAt;
      },
    };
  }

  /** A statement outside a transaction: alone under the mutex, applied directly. */
  const autocommit = ops(() => data);
  const outside = Object.fromEntries(
    Object.entries(autocommit).map(([name, fn]) => [
      name,
      async (...args: unknown[]) => {
        const release = await acquire();
        try {
          return await (fn as (...a: unknown[]) => Promise<unknown>)(...args);
        } finally {
          release();
        }
      },
    ]),
  ) as unknown as StorageOps;

  function txOf(work: { data: Data }): StorageTx {
    const tx: StorageTx = {
      ...ops(() => work.data),
      get handle() {
        return tx;
      },
      async lock() {},
      async savepoint(fn) {
        const saved = clone(work.data);
        try {
          return await fn();
        } catch (e) {
          work.data = saved;
          throw e;
        }
      },
    };
    return tx;
  }
  return {
    dialect: 'memory',
    multipleConnections: false,
    waitMs,
    ...outside,
    async transaction(fn, o = {}) {
      if (o.join !== undefined) {
        if (!handles.has(o.join as object)) throw new TypeError('tx is not a transaction handle from this memoryStorage()');
        return fn(o.join as StorageTx);
      }
      const release = await acquire();
      try {
        const work = { data: clone(data) };
        const tx = txOf(work);
        handles.add(tx);
        try {
          const result = await fn(tx);
          data = work.data;
          return result;
        } finally {
          handles.delete(tx);
        }
      } finally {
        release();
      }
    },
    async migrate() {
      return [];
    },
    async missingMigrations() {
      return [];
    },
  };
}
