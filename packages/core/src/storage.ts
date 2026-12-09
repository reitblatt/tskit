import { randomBytes } from 'node:crypto';

/** Delivery state shared by items, reports and appeals (design-storage.md §3.3). */
export interface DeliveryState {
  /** Epoch ms: not sent before this. */
  nextAttemptAt: number;
  /** Epoch ms until which one sender holds the row; null when unclaimed. */
  claimedUntil: number | null;
  /** Sends since the last success: a claim adds one. */
  attempts: number;
  lastError: string | null;
}

/** One row per item the app has synced or enqueued (primary key `ref`). */
export interface ItemRow extends DeliveryState {
  ref: string;
  /** R3: `versionHash` of the last version sent (recorded before the send). */
  sentVersion: string | null;
  /** R3: `nextSeq()` when `sentVersion` last changed. */
  sentSeq: number | null;
  /** Bumped by every `enqueueSync`; the row is pending while it is ahead of `doneGen`. */
  queuedGen: number;
  doneGen: number;
  /** Coop rejected the last version (400/413/422); cleared by a later success or enqueue. */
  rejectedAt: string | null;
  updatedAt: string;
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

export interface ReportRow extends DeliveryState {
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
  /** The Coop `/report` body, snapshotted when the report was made. */
  payload: unknown;
}

export interface AppealRow extends DeliveryState {
  id: string;
  enforcementId: string;
  userId: string;
  reason: string;
  status: 'pending' | 'submitted' | 'accepted' | 'rejected' | 'failed';
  createdAt: string;
  decidedAt: string | null;
  /** The Coop `/report/appeal` body. */
  payload: unknown;
  coopAppealId: string | null;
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
  items: ItemRow;
  webhook_events: WebhookEventRow;
  enforcements: EnforcementRow;
  reports: ReportRow;
  appeals: AppealRow;
  notifications: NotificationRow;
}

export type TableName = keyof Tables;
export type InsertRow<T extends TableName> = Tables[T];
/** Tables with delivery state, sent by the poller. */
export type DeliveryTable = 'items' | 'reports' | 'appeals';

/** Primary key field of each table: `id`, except `items` (`ref`). */
export const primaryKey = (table: TableName): string => (table === 'items' ? 'ref' : 'id');

export type Cond<V> = V | null | { lt: V } | { lte: V } | { gt: V } | { gte: V } | { in: readonly V[] } | { notNull: true };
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
  /** By primary key (`ref` for items). */
  get<T extends TableName>(table: T, id: string): Promise<Tables[T] | undefined>;
  find<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: FindOptions<Tables[T]>): Promise<Tables[T][]>;
  count<T extends TableName>(table: T, where: Where<Tables[T]>): Promise<number>;
  /** Returns the primary keys changed (`RETURNING id`). `where` must not be empty. */
  update<T extends TableName>(table: T, where: Where<Tables[T]>, patch: Partial<Tables[T]>): Promise<string[]>;
  /** Deletes up to `limit` (default 1000) matching rows; returns how many. */
  delete<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: { limit?: number }): Promise<number>;
  /** Key of the oldest due, unclaimed, pending row (items: `queued_gen > done_gen`; reports, appeals: `status = 'pending'`). */
  pickDue(table: DeliveryTable, now: number): Promise<string | undefined>;
  /**
   * Claims `key` until `until` if it is still pending, due and unclaimed (`attempts + 1`);
   * the claimed row, or undefined when another sender has it.
   */
  claim<T extends DeliveryTable>(table: T, key: string, now: number, until: number): Promise<Tables[T] | undefined>;
  /** `enqueueSync`: marks the item pending (design-storage.md §3.3); never touches the claim. */
  enqueueItem(ref: string, now: number): Promise<void>;
  /**
   * `syncItem`'s writes, as one upsert: `version` sets `sentVersion` (and `sentSeq` when the hash
   * changed); `doneGen` raises `doneGen` to at least it; `lastError`/`rejectedAt` are set as given.
   */
  recordItem(ref: string, r: { version?: { hash: string; seq: number }; doneGen?: number; lastError?: string | null; rejectedAt?: string | null }): Promise<void>;
}

export type LockKind = 'ref' | 'wh' | 'migrate';
export const LOCK_KINDS: readonly LockKind[] = ['ref', 'wh', 'migrate'];

export interface StorageTx extends StorageOps {
  /**
   * Postgres: pg_advisory_xact_lock(namespace + kind index, fnv1a32(key)). With `timeoutMs`
   * (library-owned transactions only), it loops pg_try_advisory_xact_lock until the deadline and
   * throws LockTimeout. SQLite and memory: no-op.
   */
  lock(kind: LockKind, key: string, opts?: { timeoutMs?: number }): Promise<void>;
  /** SAVEPOINT; rolls back to it if `fn` throws, then rethrows. */
  savepoint<R>(fn: () => Promise<R>): Promise<R>;
  /** The handle app hooks receive as `tx`: it carries the app's Kysely plugins. */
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
   * A handle for one hook call on `handle`, refused once `end()` runs: a hook that timed out can't
   * write into the transaction after the library moved on. Undefined: the handle is passed as is.
   */
  scopeHandle?(handle: unknown): { handle: unknown; end(): void };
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
