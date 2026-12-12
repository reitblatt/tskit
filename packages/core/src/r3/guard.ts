// R3: everything here exists because Coop sends no delivery or decision id and signs no
// timestamp. It goes once Coop does (design-storage.md §8).
import type { TrustSafetyConfig } from '../config.js';
import type { EntityData } from '../items.js';
import { type EnforcementRow, LockTimeout, type ReportRow, type Storage, type StorageTx, type WebhookEventRow, withTimeout } from '../storage.js';
import type { CoopIgnorePayload, ModerationEvent, WebhookResult } from '../webhook.js';
import { reversedSeqOf, seqOf } from './seq.js';
import { versionHash } from './versions.js';

/** Outcome prefix for a delivery that repeats one already applied (answered `duplicate: true`). */
export const DUPLICATE = 'duplicate';

/** Runs a ledger write: inside the dispatch transaction's savepoint (Postgres), or in a new library transaction. */
export type LedgerWriter = <R>(fn: (tx: StorageTx) => Promise<R>) => Promise<R>;

export interface R3Guard {
  /** Holds the body-hash lock while `run` dispatches. `tx` is the dispatch transaction on Postgres; `signal` fires at its deadline. */
  serialize(hash: string, run: (tx: StorageTx | undefined, write: LedgerWriter, signal: AbortSignal) => Promise<WebhookResult>): Promise<WebhookResult>;
  /** Pure: duplicate body, replay refusal after reversal, "moderator decision stands". Null to proceed. */
  checkAction(event: ModerationEvent, row: WebhookEventRow, ledger: EnforcementRow[], sentSeq: number): { outcome: string; refused?: string } | null;
  /** Sequence number of the latest version Coop may have (`items.sent_seq`); 0 when none was sent. */
  sentSeq(refKey: string, tx?: StorageTx): Promise<number>;
  /** Null when the Ignore is about the latest version sent; else the stale scope (before that version). */
  ignoreScope(event: ModerationEvent, refKey: string, tx?: StorageTx): Promise<{ version: number; next: number } | null>;
  bankedByFailedAttempt(row: WebhookEventRow, refKey: string): Promise<EnforcementRow['banked']>;
}

export interface R3Options {
  storage: Storage;
  config: TrustSafetyConfig;
  webhooks: { maxConcurrent: number; waitMs: number; dispatchMs: number };
  log: Pick<Console, 'error'>;
}

const FAILED: WebhookResult = { status: 500, body: { error: 'processing failed' } };

export function createR3Guard(o: R3Options): R3Guard {
  const { storage, webhooks } = o;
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

  const sentSeq = async (refKey: string, tx?: StorageTx) => (await (tx ?? storage).get('items', refKey))?.sentSeq ?? 0;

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

    checkAction(event, row, ledger, submitted) {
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
      // One recorded version per item: an Ignore about anything else is stale, and its scope is
      // everything before the latest version sent (design-storage.md §8 lists the degradations).
      const item = await (tx ?? storage).get('items', refKey);
      const coopData = (event.raw as CoopIgnorePayload | undefined)?.data;
      if (!item?.sentVersion || !coopData || typeof coopData !== 'object') return null;
      if (versionHash(o.config.entities[event.ref.entity]!, coopData as EntityData) === item.sentVersion) return null;
      return { version: -Infinity, next: item.sentSeq ?? 0 };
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

    sentSeq,
  };
}

/** Ignore version scope: holds about versions up to the Ignore's (a gate hold is about the version after it). */
export const holdsInScope = (holds: EnforcementRow[], stale: { version: number; next: number } | null) =>
  holds.filter((e) => !stale || seqOf(e) < (e.decidedBy === 'gate' ? stale.version : stale.next));

/** Reports made in a millisecond before sequence number `before`. */
export const reportsBefore = (reports: ReportRow[], before: number) => reports.filter((r) => Date.parse(r.createdAt) < Math.floor(before / 1000));
