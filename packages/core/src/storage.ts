import { randomBytes } from 'node:crypto';

export interface OutboxRow {
  id: string;
  /** Database-assigned delivery order. */
  pos: number;
  /** `nextSeq()` when written: orders the row against decisions for the R3 guards. */
  seq: number;
  kind: 'item' | 'report' | 'appeal';
  /** Rows with the same key are delivered in `pos` order (an item's edits, for example). */
  orderKey: string;
  refId: string | null;
  payload: unknown;
  status: 'pending' | 'done' | 'parked';
  /** Incremented when a row is claimed: a row with attempts > 0 was handed to Coop at least once. */
  attempts: number;
  nextAttemptAt: number;
  /** Epoch ms until which a claim holds the row; 0 when unclaimed. */
  leaseUntil: number;
  claimToken: string | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
  /** An item version submitted by a library effect (e.g. `suspended` set), not by the app. */
  byEffect: boolean;
}

export interface WebhookEventRow {
  id: string;
  /** `Coop-Delivery-Id` when Coop sent one, else the body hash + received-time bucket. */
  eventId: string;
  /** sha256 of the raw body. */
  hash: string;
  /** `Coop-Delivery-Id` header: the same on every retry of one delivery. Not covered by the signature. */
  deliveryId: string | null;
  kind: string;
  ref: string | null;
  body: string;
  signature: string | null;
  receivedAt: number;
  processedAt: number | null;
  outcome: string | null;
  error: string | null;
  /** HMA content a failed attempt already banked, reused by the retry. */
  banked: { bank: string; contentId: number | string | null } | null;
}

export interface EnforcementRow {
  id: string;
  ref: string;
  effect: string;
  coopActionId: string | null;
  policies: { id: string; name?: string }[];
  decidedBy: 'moderator' | 'rule' | 'strikes' | 'gate';
  actor: string | null;
  reason: string | null;
  /** App id of the user the decision is about (author or the user themself). */
  subject: string | null;
  state: string | null;
  appealable: boolean;
  /** HMA content this decision added to a bank, removed again if the decision is reversed on appeal. */
  banked: { bank: string; contentId: number | string | null } | null;
  /** Body hashes of the webhooks that applied it: a byte-identical delivery is the same decision. */
  eventHashes: string[] | null;
  createdAt: string;
  reversedAt: string | null;
  /** `nextSeq()` when created and reversed, to order decisions against item submissions. */
  seq: number;
  reversedSeq: number | null;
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
  userId: string;
  reason: string;
  status: 'pending' | 'submitted' | 'accepted' | 'rejected' | 'failed';
  createdAt: string;
  decidedAt: string | null;
}

export interface NotificationRow {
  id: string;
  seq: number;
  userId: string;
  kind: string;
  message: string;
  link: string | null;
  ref: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface Tables {
  outbox: OutboxRow;
  webhook_events: WebhookEventRow;
  enforcements: EnforcementRow;
  reports: ReportRow;
  appeals: AppealRow;
  notifications: NotificationRow;
}

export type TableName = keyof Tables;
/** A row as inserted: `outbox.pos` is assigned by the database. */
export type InsertRow<T extends TableName> = T extends 'outbox' ? Omit<OutboxRow, 'pos'> : Tables[T];

export type Cond<V> = V | null | { lt: V } | { lte: V } | { gt: V } | { gte: V } | { in: readonly V[] };
/** AND of all keys; `null` = IS NULL. */
export type Where<R> = { [K in keyof R]?: Cond<NonNullable<R[K]>> };
export interface FindOptions<R> {
  orderBy?: keyof R & string;
  desc?: boolean;
  limit?: number;
  columns?: (keyof R & string)[];
}

export interface StorageOps {
  /** With `onConflict: 'nothing'`, returns false instead of inserting when a unique index already has the row. */
  insert<T extends TableName>(table: T, row: InsertRow<T>, opts?: { onConflict?: 'nothing' }): Promise<boolean>;
  get<T extends TableName>(table: T, id: string): Promise<Tables[T] | undefined>;
  find<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: FindOptions<Tables[T]>): Promise<Tables[T][]>;
  count<T extends TableName>(table: T, where: Where<Tables[T]>): Promise<number>;
  /** Returns the ids changed (`RETURNING id`). `where` must not be empty. */
  update<T extends TableName>(table: T, where: Where<Tables[T]>, patch: Partial<Tables[T]>): Promise<string[]>;
  /** Deletes up to `limit` (default 1000) matching rows; returns how many. */
  delete<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: { limit?: number }): Promise<number>;
  /** Pending outbox rows that are first by `pos` among pending rows of their order key, due, and not leased. */
  dueOutboxHeads(now: number, limit: number, key?: string): Promise<OutboxRow[]>;
}

export type LockKind = 'item' | 'ref' | 'wh' | 'outbox' | 'migrate';
export const LOCK_KINDS: readonly LockKind[] = ['item', 'ref', 'wh', 'outbox', 'migrate'];

export interface StorageTx extends StorageOps {
  /**
   * Postgres: pg_advisory_xact_lock(namespace + kind index, fnv1a32(key)). With `timeoutMs`
   * (library-owned transactions only), it loops pg_try_advisory_xact_lock until the deadline and
   * throws LockTimeout. SQLite and memory: no-op.
   */
  lock(kind: LockKind, key: string, opts?: { timeoutMs?: number }): Promise<void>;
  /** SAVEPOINT; rolls back to it if `fn` throws, then rethrows. */
  savepoint<R>(fn: () => Promise<R>): Promise<R>;
  /** The handle app hooks and `schedule()` receive as `tx`: it carries the app's Kysely plugins. */
  readonly handle: unknown;
}

export type IsolationLevel = 'read committed' | 'repeatable read' | 'serializable';

export interface TransactionOptions<Tx> {
  /** An app transaction handle to run in, once, with no commit, rollback or retry. */
  join?: Tx;
  /** Postgres: retry on 40001/40P01 (3 attempts in total). Default true. */
  retry?: boolean;
  /** Levels a joined transaction may have. Default: any. */
  isolation?: readonly IsolationLevel[];
}

export interface Storage<Tx = unknown> extends StorageOps {
  readonly dialect: 'postgres' | 'sqlite' | 'memory';
  /** False on single-connection storages (SQLite, memory): waits and hooks are bounded by `waitMs`. */
  readonly multipleConnections: boolean;
  /** Bound on waits for the connection and on hooks inside transactions (single connection). Default 5000. */
  readonly waitMs: number;
  /**
   * Runs `fn` in a new library transaction (Postgres: READ COMMITTED, 3 attempts on 40001/40P01
   * unless `retry: false`, so `fn` must only touch the database; SQLite: BEGIN IMMEDIATE). With
   * `join` (an app transaction handle), it runs `fn` inside that transaction once. A `join` that
   * isn't a transaction handle, or has an isolation level not in `isolation`, throws.
   */
  transaction<R>(fn: (tx: StorageTx) => Promise<R>, opts?: TransactionOptions<Tx>): Promise<R>;
  /** Applies missing migrations; returns their ids. */
  migrate(): Promise<string[]>;
  /** Migration ids the database lacks. Throws on prototype tables. */
  missingMigrations(): Promise<string[]>;
}

/** A wait for the only database connection (SQLite, memory) ran out. */
export class ConnectionTimeoutError extends Error {
  override name = 'ConnectionTimeoutError';
}

export class LockTimeout extends Error {
  override name = 'LockTimeout';
}

export const newId = (prefix: string): string => `${prefix}_${randomBytes(9).toString('base64url')}`;

/** 32-bit FNV-1a of the key's UTF-8 bytes, as a signed int4. */
export function fnv1a32(key: string): number {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(key, 'utf8')) {
    h ^= b;
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
}

/** Rejects with `message()` after `ms` unless `p` settles first. */
export function withTimeout<R>(p: Promise<R>, ms: number, message: () => Error): Promise<R> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(message()), ms);
    timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
