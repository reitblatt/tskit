// R3: Coop signs no timestamp and sends no decision id, so decisions are ordered against item
// submissions by this process's sequence numbers.
import type { EnforcementRow } from '../storage.js';

let lastSeq = 0;
/** Wall clock × 1000, monotonic within one process. */
export function nextSeq(): number {
  lastSeq = Math.max(lastSeq + 1, Date.now() * 1000);
  return lastSeq;
}

export const seqOf = (e: EnforcementRow): number => e.seq;
export const reversedSeqOf = (e: EnforcementRow): number => e.reversedSeq ?? Infinity;

/** Event id when Coop sends no `Coop-Delivery-Id`: body hash + receive time. */
export function eventIdFor(hash: string, receivedAt: number): string {
  return `${hash.slice(0, 24)}.${receivedAt.toString(36)}`;
}
