// R3: everything here exists because Coop sends no delivery or decision id and signs no
// timestamp. It goes once Coop does (design-storage.md §6).
import { AsyncLocalStorage } from 'node:async_hooks';

import type { TrustSafetyConfig } from '../config.js';
import type { EntityData } from '../items.js';
import type { EntityRef } from '../refs.js';
import { type EnforcementRow, LockTimeout, type OutboxRow, type ReportRow, type Storage, type StorageTx, type WebhookEventRow, withTimeout } from '../storage.js';
import type { CoopIgnorePayload, ModerationEvent, WebhookResult } from '../webhook.js';
import { reversedSeqOf, seqOf } from './seq.js';
import { sameItemVersion } from './versions.js';

/** Outcome prefix for a delivery that repeats one already applied (answered `duplicate: true`). */
export const DUPLICATE = 'duplicate';

/** Runs a ledger write: inside the dispatch transaction's savepoint (Postgres), or in a new library transaction. */
export type LedgerWriter = <R>(fn: (tx: StorageTx) => Promise<R>) => Promise<R>;

export interface R3Guard {
  /** Holds the body-hash lock while `run` dispatches. `tx` is the dispatch transaction on Postgres; `signal` fires at its deadline. */
  serialize(hash: string, run: (tx: StorageTx | undefined, write: LedgerWriter, signal: AbortSignal) => Promise<WebhookResult>): Promise<WebhookResult>;
  /** Pure: duplicate body, replay refusal after reversal, "moderator decision stands". Null to proceed. */
  checkAction(event: ModerationEvent, row: WebhookEventRow, ledger: EnforcementRow[], lastSent: OutboxRow | undefined): { outcome: string; refused?: string } | null;
  ignoreScope(event: ModerationEvent, refKey: string, tx?: StorageTx): Promise<{ version: number; next: number } | null>;
  bankedByFailedAttempt(row: WebhookEventRow, refKey: string): Promise<EnforcementRow['banked']>;
  /** Rows for `key` that Coop may already have, newest first. */
  sentRows(key: string, tx?: StorageTx): Promise<OutboxRow[]>;
  runAsEffect<R>(fn: () => R): R;
  isEffect(): boolean;
}

export interface R3Options {
  storage: Storage;
  config: TrustSafetyConfig;
  maxAttempts: number;
  webhooks: { maxConcurrent: number; waitMs: number; dispatchMs: number };
  log: Pick<Console, 'error'>;
}

const FAILED: WebhookResult = { status: 500, body: { error: 'processing failed' } };

export function createR3Guard(o: R3Options): R3Guard {
  const { storage, webhooks } = o;
  const inEffect = new AsyncLocalStorage<true>();
  const tails = new Map<string, Promise<void>>();
  let active = 0;
  const waiting: (() => void)[] = [];
  const slot = (deadline: number) =>
    new Promise<boolean>((resolve) => {
      if (active < webhooks.maxConcurrent) return resolve(Boolean(++active));
      const go = () => {
        clearTimeout(timer);
        active++;
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (waiting.includes(go)) waiting.splice(waiting.indexOf(go), 1);
        resolve(false);
      }, deadline - Date.now());
      waiting.push(go);
    });

  const sentRows = async (key: string, tx?: StorageTx) =>
    (await (tx ?? storage).find('outbox', { orderKey: key }, { orderBy: 'pos', desc: true })).filter((r) =>
      r.status === 'parked' ? r.attempts >= o.maxAttempts : r.status === 'done' || r.attempts > 0,
    );

  /** Whether `coopData` is the version in `row`. Whether the owner deleted the item doesn't make a new version. */
  const isVersion = (ref: EntityRef, row: OutboxRow, coopData: unknown) => {
    const entity = o.config.entities[ref.entity]!;
    const sent = (row.payload as { items?: { data?: EntityData }[] } | undefined)?.items?.[0]?.data;
    if (!sent || !coopData || typeof coopData !== 'object') return true;
    const deleted = entity.roles?.isDeleted;
    return sameItemVersion(entity, sent, coopData as EntityData, new Set(deleted ? [deleted] : []));
  };

  return {
    async serialize(hash, run) {
      const deadline = Date.now() + webhooks.waitMs;
      if (storage.dialect !== 'postgres') {
        const prev = tails.get(hash) ?? Promise.resolve();
        let done!: () => void;
        const tail = prev.then(() => new Promise<void>((r) => (done = r)));
        tails.set(hash, tail);
        void tail.then(() => tails.get(hash) === tail && tails.delete(hash));
        // A waiter that gives up still passes the turn on once its predecessor is done.
        const turn = await withTimeout(prev, webhooks.waitMs, () => new LockTimeout(hash)).then(() => true, () => false);
        try {
          return turn ? await run(undefined, (fn) => storage.transaction(fn), new AbortController().signal) : FAILED;
        } finally {
          void prev.then(() => done());
        }
      }
      if (!(await slot(deadline))) return FAILED;
      const expiry = new AbortController();
      const timer = setTimeout(() => expiry.abort(new Error(`dispatch exceeded webhooks.dispatchMs (${webhooks.dispatchMs} ms)`)), webhooks.dispatchMs);
      try {
        return await storage.transaction(
          async (t) => {
            await t.lock('wh', hash, { timeoutMs: Math.max(0, deadline - Date.now()) });
            return run(t, (fn) => t.savepoint(() => fn(t)), expiry.signal);
          },
          { retry: false },
        );
      } catch (e) {
        if (!(e instanceof LockTimeout)) o.log.error('[tskit webhook] dispatch transaction failed', e);
        return FAILED;
      } finally {
        clearTimeout(timer);
        active--;
        waiting.shift()?.();
      }
    },

    checkAction(event, row, ledger, lastSent) {
      const submitted = lastSent?.seq ?? 0;
      // A byte-identical body is the same decision (a retry, or a replay: Coop's signature has no timestamp).
      const same = ledger.filter((e) => e.eventHashes?.includes(row.hash));
      if (same.some((e) => !e.reversedAt)) return { outcome: `${DUPLICATE}: already applied ${event.effect}` };
      const refuse = (refused: string) => ({ outcome: `ignored: ${refused}`, refused });
      // Rules fire once per submitted version, so a rule's body re-applied after it was reversed
      // needs a newer version of the item. Moderators, API-key actions and strike thresholds can
      // legitimately decide again on an unchanged item with a byte-identical body.
      if (event.by === 'rule' && same.length && !same.some((e) => submitted > reversedSeqOf(e))) return refuse('this decision was reversed');
      // A rule hit on a version a moderator has since ruled on must not override them.
      if (event.by === 'rule') {
        const decided = ledger.filter((e) => !e.reversedAt && e.decidedBy === 'moderator');
        if (decided.length && !decided.every((e) => submitted > seqOf(e))) return refuse('moderator decision stands');
      }
      return null;
    },

    async ignoreScope(event, refKey, tx) {
      // Only versions the app submitted after the Ignore's are newer: versions submitted by
      // effects (a suspension setting `suspended`) aren't news to a moderator.
      const versions = await sentRows(`item:${refKey}`, tx);
      const coopData = (event.raw as CoopIgnorePayload | undefined)?.data;
      const about = versions.findIndex((v) => isVersion(event.ref, v, coopData));
      const newer = (about >= 0 ? versions.slice(0, about) : versions).filter((v) => !v.byEffect);
      if (!newer.length) return null;
      return about >= 0 ? { version: versions[about]!.seq, next: newer.at(-1)!.seq } : { version: -Infinity, next: newer[0]!.seq };
    },

    async bankedByFailedAttempt(row, refKey) {
      // Only a failed copy that no later copy processed, and never content an appeal took out since.
      const copies = (await storage.find('webhook_events', { hash: row.hash })).filter((e) => e.id !== row.id);
      const unbanked = (await storage.find('enforcements', { ref: refKey })).filter((e) => e.reversedAt && e.banked);
      const failed = copies
        .filter((e) => e.error !== null && e.banked)
        .filter((e) => !copies.some((c) => c.error === null && c.outcome !== null && c.receivedAt >= e.receivedAt))
        .filter((e) => !unbanked.some((u) => u.banked!.bank === e.banked!.bank && u.banked!.contentId === e.banked!.contentId))
        .sort((a, b) => b.receivedAt - a.receivedAt);
      return failed[0]?.banked ?? null;
    },

    sentRows,
    runAsEffect: (fn) => inEffect.run(true, fn),
    isEffect: () => inEffect.getStore() === true,
  };
}

/** Ignore version scope: holds about versions up to the Ignore's (a gate hold is about the version after it). */
export const holdsInScope = (holds: EnforcementRow[], stale: { version: number; next: number } | null) =>
  holds.filter((e) => !stale || seqOf(e) < (e.decidedBy === 'gate' ? stale.version : stale.next));

/** Reports made in a millisecond before sequence number `before`. */
export const reportsBefore = (reports: ReportRow[], before: number) => reports.filter((r) => Date.parse(r.createdAt) < Math.floor(before / 1000));
