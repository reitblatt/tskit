import type { AnyTrustSafety, EntityRef, MediaHooks } from '@tskit/core';
import { formatRef } from '@tskit/core';

import { HmaClient, type HmaLookupResult } from './hma.js';

export type GateVerdict = 'allow' | 'hold' | 'block';

export interface GateResult {
  verdict: GateVerdict;
  /** Bank keys (from the config) that matched. */
  banks: string[];
  matches: HmaLookupResult['matches'];
  /** Set when HMA failed and `onError` decided the verdict. */
  error?: string;
  /** The media yielded no usable hash, so nothing could match it: allowed, not an HMA failure. */
  unhashable?: true;
  ms: number;
}

export interface MediaOptions {
  /** Media bytes for an entity, for `bank:` actions. */
  read?: (ref: EntityRef) => Uint8Array | Promise<Uint8Array>;
  hma?: HmaClient;
  timeoutMs?: number;
}

export interface MediaApi extends Required<MediaHooks> {
  readonly hma: HmaClient;
  /**
   * Pre-publish gate: synchronous HMA lookup against the gate's banks only.
   * With `ref`, a hold or block is recorded in the ledger (`by: 'gate'`) until a moderator decides,
   * and the item's owner is notified (`messages.gateHold` / `gateBlock`). The item must already
   * load, so its owner is known: insert it (unpublished) before checking. Pass the app's
   * transaction as `tx` to record in it (the HMA lookup itself runs before any database work).
   */
  check(input: { bytes: Uint8Array; ref?: EntityRef; filename?: string; tx?: unknown }): Promise<GateResult>;
  /** Add bytes (or an entity's media, via `read`) to a configured bank. */
  addToBank(bankKey: string, target: EntityRef | Uint8Array, metadata?: { contentId?: string }): Promise<{ id?: number }>;
  /** Remove content (by the HMA id `addToBank` returned) from a configured bank. */
  removeFromBank(bankKey: string, contentId: number | string): Promise<unknown>;
  /** HMA bank name for a configured bank key (from the state file). */
  hmaName(bankKey: string): string;
  indexStatus(): Promise<unknown>;
}

/** `createTrustSafety({ ..., media: hmaMedia({ read }) })` → `ts.media`. */
export function hmaMedia(opts: MediaOptions = {}): (ts: AnyTrustSafety) => MediaApi {
  return (ts) => {
    const url = ts.config.hma?.url;
    const hma = opts.hma ?? (url ? new HmaClient({ url, timeoutMs: opts.timeoutMs }) : null);
    const requireHma = () => {
      if (!hma) throw new Error('hma.url is not configured');
      return hma;
    };
    const hmaName = (bankKey: string) => {
      const bank = ts.state.banks?.[bankKey];
      if (!bank) throw new Error(`bank '${bankKey}' is not in the state file: run \`tskit sync\``);
      return bank.hmaName;
    };

    const api: MediaApi = {
      get hma() {
        return requireHma();
      },
      hmaName,

      async check({ bytes, ref, filename, tx }) {
        const gate = ts.config.media?.gate ?? {};
        const block = gate.block ?? [];
        const hold = gate.hold ?? [];
        const keys = [...new Set([...block, ...hold])];
        const started = Date.now();
        let result: GateResult;
        if (!keys.length) {
          result = { verdict: 'allow', banks: [], matches: [], ms: 0 };
        } else {
          try {
            const names = new Map(keys.map((k) => [hmaName(k), k]));
            const found = await requireHma().lookup(bytes, [...names.keys()], { filename });
            const banks = found.matchedBanks.map((n) => names.get(n)).filter((k): k is string => Boolean(k));
            const verdict: GateVerdict = banks.some((b) => block.includes(b)) ? 'block' : banks.some((b) => hold.includes(b)) ? 'hold' : 'allow';
            result = { verdict, banks, matches: found.matches, ...(found.unhashable ? { unhashable: true } : {}), ms: Date.now() - started };
          } catch (e) {
            // Never publish unchecked media by accident: the default is to hold it for review.
            result = { verdict: gate.onError ?? 'hold', banks: [], matches: [], error: (e as Error).message, ms: Date.now() - started };
          }
        }
        if (ref && result.verdict !== 'allow') {
          await ts.recordEnforcement({
            ref,
            effect: `gate:${result.verdict}`,
            state: result.verdict === 'block' ? 'blocked' : 'held',
            by: 'gate',
            reason: result.error ? `media check failed: ${result.error}` : `matched ${result.banks.join(', ')}`,
            notice: result.verdict === 'block' ? ts.messages.gateBlock : ts.messages.gateHold,
          }, { tx });
        }
        return result;
      },

      async addToBank(bankKey, target, metadata = {}) {
        let bytes: Uint8Array;
        let contentId = metadata.contentId;
        if (target instanceof Uint8Array) bytes = target;
        else {
          if (!opts.read) throw new Error('hmaMedia({ read }) is required to bank an entity');
          bytes = await opts.read(target);
          contentId ??= formatRef(target);
        }
        return requireHma().addContent(hmaName(bankKey), bytes, contentId ? { content_id: contentId } : {});
      },

      removeFromBank: (bankKey, contentId) => requireHma().removeContent(hmaName(bankKey), contentId),

      indexStatus: () => requireHma().indexStatus(),
    };
    return api;
  };
}
