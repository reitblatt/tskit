import { randomBytes } from 'node:crypto';

export interface OutboxRow {
  id: string;
  seq: number;
  kind: 'item' | 'report' | 'appeal';
  /** Rows with the same key are delivered in order (an item's edits, for example). */
  key: string;
  refId: string | null;
  payload: unknown;
  status: 'pending' | 'done' | 'parked';
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
  /** An item version submitted by a library effect (e.g. `suspended` set), not by the app. */
  byEffect?: boolean | null;
}

export interface WebhookEventRow {
  id: string;
  /** `Coop-Delivery-Id` when Coop sent one, else the body hash + received-time bucket. */
  eventId: string;
  /** sha256 of the raw body. */
  hash: string;
  /** `Coop-Delivery-Id` header: the same on every retry of one delivery. Not covered by the signature. */
  deliveryId?: string | null;
  kind: string;
  ref: string | null;
  body: string;
  signature: string | null;
  receivedAt: number;
  processedAt: number | null;
  outcome: string | null;
  error: string | null;
  /** HMA content a failed attempt already banked, reused by the retry. */
  banked?: { bank: string; contentId: number | string | null } | null;
}

export interface EnforcementRow {
  id: string;
  ref: string;
  effect: string;
  coopActionId: string | null;
  policies: { id: string; name?: string }[];
  by: 'moderator' | 'rule' | 'strikes' | 'gate';
  actor: string | null;
  reason: string | null;
  /** App id of the user the decision is about (author or the user themself). */
  subject: string | null;
  state: string | null;
  appealable: boolean;
  /** HMA content this decision added to a bank, removed again if the decision is reversed on appeal. */
  banked?: { bank: string; contentId: number | string | null } | null;
  /** Body hashes of the webhooks that applied it: a byte-identical delivery is the same decision. */
  eventHashes?: string[] | null;
  createdAt: string;
  reversedAt: string | null;
  /** `nextSeq()` when created and reversed, to order decisions against item submissions. */
  seq?: number | null;
  reversedSeq?: number | null;
}

export interface ReportRow {
  id: string;
  reporter: string;
  target: string;
  policy: string;
  details: string;
  status: 'pending' | 'submitted' | 'resolved' | 'failed';
  coopReportId: string | null;
  resolution: 'actioned' | 'no_violation' | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface AppealRow {
  id: string;
  enforcementId: string;
  user: string;
  reason: string;
  status: 'pending' | 'submitted' | 'accepted' | 'rejected' | 'failed';
  createdAt: string;
  decidedAt: string | null;
}

export interface NotificationRow {
  id: string;
  seq: number;
  user: string;
  kind: string;
  message: string;
  link: string | null;
  ref: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface Tables {
  tskit_outbox: OutboxRow;
  tskit_webhook_events: WebhookEventRow;
  tskit_enforcements: EnforcementRow;
  tskit_reports: ReportRow;
  tskit_appeals: AppealRow;
  tskit_notifications: NotificationRow;
}

export type TableName = keyof Tables;

export interface FindOptions<R> {
  orderBy?: keyof R & string;
  desc?: boolean;
  limit?: number;
}

/**
 * Library-owned tables. Synchronous on purpose: with an adapter on the app's own
 * connection, an outbox write inside the app's transaction commits with it.
 */
export interface Storage {
  insert<T extends TableName>(table: T, row: Tables[T]): void;
  update<T extends TableName>(table: T, id: string, patch: Partial<Tables[T]>): void;
  get<T extends TableName>(table: T, id: string): Tables[T] | undefined;
  /** Equality match on every key of `where`; `null` matches NULL. */
  find<T extends TableName>(table: T, where: Partial<Tables[T]>, opts?: FindOptions<Tables[T]>): Tables[T][];
  /** Deletes rows matching `where` whose `column` is below `before`. Returns how many. */
  deleteBefore<T extends TableName>(table: T, column: keyof Tables[T] & string, before: number | string, where?: Partial<Tables[T]>): number;
  /**
   * Nested calls join the outer transaction, and so does a call made while a transaction the
   * library didn't open is in progress on the same connection (that is how `submit()` joins the
   * app's transaction). Library writes that aren't part of an app call wait for `busy()` first.
   */
  transaction<R>(fn: () => R): R;
  /** True while a transaction the library didn't open is in progress on the connection. */
  busy?(): boolean;
}

export class StorageBusyError extends Error {
  override name = 'StorageBusyError';
}

/** A wait for the shared connection needs a positive, finite timeout: 0 or less would fail every busy write at once. */
export function assertTimeout(ms: unknown, name: string): void {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) throw new RangeError(`${name} must be a positive number of milliseconds (got ${String(ms)})`);
}

/**
 * Waits until no app transaction is open on the shared connection, so a library write can't
 * join (and roll back with) an unrelated transaction an app holds across an `await`.
 */
export async function whenIdle(storage: Storage, timeoutMs = 5_000): Promise<void> {
  if (!storage.busy?.()) return;
  const deadline = Date.now() + timeoutMs;
  while (storage.busy()) {
    if (Date.now() >= deadline) {
      throw new StorageBusyError(
        `a transaction has been open on the shared database connection for over ${timeoutMs} ms: ` +
          'keep app transactions synchronous (no await inside), and call ts.report()/ts.appeal() outside them',
      );
    }
    await new Promise((r) => setTimeout(r, 2));
  }
}

/**
 * Runs the synchronous `fn` once no app transaction is open. `busy()` is re-checked in the same
 * tick as `fn`, so app code that opens a transaction between `whenIdle` resolving and `fn`
 * running can't have `fn` read its uncommitted rows or write into it.
 */
export async function whenIdleThen<R>(storage: Storage, fn: () => R, timeoutMs = 5_000): Promise<R> {
  assertTimeout(timeoutMs, 'whenIdleThen timeoutMs');
  // One deadline for the whole wait: an app opening transaction after transaction can't extend it.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await whenIdle(storage, Math.max(0, deadline - Date.now()));
    if (!storage.busy?.()) return fn();
    if (Date.now() >= deadline) throw new StorageBusyError(`the shared database connection stayed busy for over ${timeoutMs} ms`);
  }
}

type ColumnType = 'text' | 'int' | 'json' | 'bool';

export const SCHEMA: { [T in TableName]: { columns: Record<keyof Tables[T] & string, ColumnType>; indexes: string[][] } } = {
  tskit_outbox: {
    columns: {
      id: 'text', seq: 'int', kind: 'text', key: 'text', refId: 'text', payload: 'json', status: 'text', attempts: 'int',
      nextAttemptAt: 'int', lastError: 'text', createdAt: 'text', deliveredAt: 'text', byEffect: 'bool',
    },
    indexes: [['status', 'seq'], ['key', 'seq']],
  },
  tskit_webhook_events: {
    columns: {
      id: 'text', eventId: 'text', hash: 'text', deliveryId: 'text', kind: 'text', ref: 'text', body: 'text', signature: 'text',
      receivedAt: 'int', processedAt: 'int', outcome: 'text', error: 'text', banked: 'json',
    },
    indexes: [['hash'], ['eventId'], ['deliveryId'], ['receivedAt']],
  },
  tskit_enforcements: {
    columns: {
      id: 'text', ref: 'text', effect: 'text', coopActionId: 'text', policies: 'json', by: 'text', actor: 'text', reason: 'text',
      subject: 'text', state: 'text', appealable: 'bool', banked: 'json', eventHashes: 'json', createdAt: 'text', reversedAt: 'text',
      seq: 'int', reversedSeq: 'int',
    },
    indexes: [['ref'], ['subject']],
  },
  tskit_reports: {
    columns: {
      id: 'text', reporter: 'text', target: 'text', policy: 'text', details: 'text', status: 'text', coopReportId: 'text',
      resolution: 'text', createdAt: 'text', resolvedAt: 'text',
    },
    indexes: [['reporter'], ['target', 'status']],
  },
  tskit_appeals: {
    columns: { id: 'text', enforcementId: 'text', user: 'text', reason: 'text', status: 'text', createdAt: 'text', decidedAt: 'text' },
    indexes: [['enforcementId'], ['user']],
  },
  tskit_notifications: {
    columns: { id: 'text', seq: 'int', user: 'text', kind: 'text', message: 'text', link: 'text', ref: 'text', createdAt: 'text', readAt: 'text' },
    indexes: [['user', 'seq']],
  },
};

export const newId = (prefix: string): string => `${prefix}_${randomBytes(9).toString('base64url')}`;

let lastSeq = 0;
/** Monotonic sequence number for ordering rows created in the same millisecond. */
export function nextSeq(): number {
  lastSeq = Math.max(lastSeq + 1, Date.now() * 1000);
  return lastSeq;
}
