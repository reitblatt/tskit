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
}

export interface WebhookEventRow {
  id: string;
  /** sha256 of the raw body + received-time bucket: Coop sends no delivery id. */
  eventId: string;
  hash: string;
  kind: string;
  ref: string | null;
  body: string;
  signature: string | null;
  receivedAt: number;
  processedAt: number | null;
  outcome: string | null;
  error: string | null;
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
  createdAt: string;
  reversedAt: string | null;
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
  transaction<R>(fn: () => R): R;
}

type ColumnType = 'text' | 'int' | 'json' | 'bool';

export const SCHEMA: { [T in TableName]: { columns: Record<keyof Tables[T] & string, ColumnType>; indexes: string[][] } } = {
  tskit_outbox: {
    columns: {
      id: 'text', seq: 'int', kind: 'text', key: 'text', refId: 'text', payload: 'json', status: 'text', attempts: 'int',
      nextAttemptAt: 'int', lastError: 'text', createdAt: 'text', deliveredAt: 'text',
    },
    indexes: [['status', 'seq']],
  },
  tskit_webhook_events: {
    columns: {
      id: 'text', eventId: 'text', hash: 'text', kind: 'text', ref: 'text', body: 'text', signature: 'text', receivedAt: 'int',
      processedAt: 'int', outcome: 'text', error: 'text',
    },
    indexes: [['hash'], ['eventId'], ['receivedAt']],
  },
  tskit_enforcements: {
    columns: {
      id: 'text', ref: 'text', effect: 'text', coopActionId: 'text', policies: 'json', by: 'text', actor: 'text', reason: 'text',
      subject: 'text', state: 'text', appealable: 'bool', banked: 'json', createdAt: 'text', reversedAt: 'text',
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
