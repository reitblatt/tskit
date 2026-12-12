import { nextSeq } from './r3/seq.js';
import type { EntityRef } from './refs.js';
import { newId, type NotificationRow, type StorageTx } from './storage.js';

/** A message the library decided a user should get (design-storage.md §5). */
export interface Notice {
  user: EntityRef;
  kind: string;
  message: string;
  link: string | null;
  /** The item it is about (`post:p1`), if any. */
  ref: string | null;
  cause: 'decision' | 'released' | 'report_resolved' | 'appeal_decided' | 'gate' | 'app';
}

export interface NotifyContext<Tx = unknown> {
  /** The transaction the decision is written in (the app's, when joined): write or enqueue through it. */
  tx: Tx;
  /** True inside the app's transaction (`{ tx }` passed to tskit), whose commit tskit can't see. */
  joined: boolean;
  /**
   * Runs `fn` after tskit's commit, for channels that can't join the transaction: at most once,
   * lost if the process dies first, dropped if the hook throws or the transaction rolls back.
   * Throws when `joined`.
   */
  afterCommit(fn: () => unknown): void;
}

/**
 * Delivers a notice. Runs inside the ledger transaction, in a savepoint: if it throws, its writes
 * roll back, `notify.failed` is emitted, and the decision still commits. In a joined call the
 * decision commits only if the app's transaction does, and `notify.failed` is emitted when the
 * call returns, whatever the app then does.
 */
export type NotifyHook<Tx = unknown> = (n: Notice, ctx: NotifyContext<Tx>) => Promise<void>;

/** What the library hands its own inbox hook beside the public context. */
export const NOTIFY_INTERNAL = Symbol('tskit.notify');
export interface NotifyInternal {
  t: StorageTx;
  /** Queues `notification.created` for after commit. */
  created(row: NotificationRow): void;
}

const inboxes = new WeakSet<NotifyHook>();

/** Whether `hook` is tskit's inbox: then `ts.inbox()`'s routes and `<ts-notifications>` are served. */
export const isInbox = <Tx>(hook: NotifyHook<Tx> | false | undefined): boolean => Boolean(hook && inboxes.has(hook as NotifyHook));

/**
 * The default `notify` hook: writes the notice to `tskit_notifications` in the decision's
 * transaction, for `ts.inbox()`, the `/me/notifications` routes and `<ts-notifications>`.
 */
export function inboxNotify(): NotifyHook {
  const hook: NotifyHook = async (n, ctx) => {
    const internal = (ctx as NotifyContext & { [NOTIFY_INTERNAL]?: NotifyInternal })[NOTIFY_INTERNAL];
    if (!internal) throw new Error("inboxNotify() runs only as tskit's notify hook");
    const row: NotificationRow = {
      id: newId('ntf'),
      seq: nextSeq(),
      userId: n.user.id,
      kind: n.kind,
      message: n.message,
      link: n.link,
      ref: n.ref,
      createdAt: new Date().toISOString(),
      readAt: null,
    };
    await internal.t.insert('notifications', row);
    internal.created(row);
  };
  inboxes.add(hook);
  return hook;
}
