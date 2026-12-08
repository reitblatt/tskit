import { createHash, createPublicKey, type KeyObject, verify } from 'node:crypto';

import type { EntityRef } from './refs.js';

/**
 * Coop signs the exact request body (RSASSA-PKCS1-v1_5, SHA-256) and sends the base64
 * signature in `Coop-Signature`. No timestamp, no URL: verify the raw bytes only.
 */
export function verifySignature(publicKey: KeyObject | string, rawBody: Uint8Array, signature: string | undefined | null): boolean {
  if (!signature || typeof signature !== 'string' || !rawBody?.length) return false;
  try {
    const key = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey;
    return verify('sha256', rawBody, key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export type PayloadShape = 'action' | 'dismiss' | 'appeal' | 'unknown';

interface ItemIdentifier {
  id: string;
  typeId: string;
  typeName?: string;
}

export interface CoopActionPayload {
  action: { id: string };
  item: ItemIdentifier;
  creator?: ItemIdentifier;
  policies?: { id: string; name?: string; penalty?: string }[];
  rules?: { id: string; name?: string }[];
  actorEmail?: string;
  decisionReason?: string;
  custom?: { tskit?: { effect?: string }; reason?: string; reportHistory?: { reason?: string; reporter?: ItemIdentifier }[] } & Record<string, unknown>;
  userStrikeCount?: number;
}

export interface CoopIgnorePayload {
  id: string;
  typeId: string;
  data?: Record<string, unknown>;
}

export interface CoopAppealPayload {
  appealId: string;
  appealDecision: 'ACCEPT' | 'REJECT';
  item?: ItemIdentifier;
  appealedBy?: ItemIdentifier;
  custom?: Record<string, unknown>;
}

/** Coop sends three unrelated shapes to the same URL; tell them apart by their keys, never by URL. */
export function classifyPayload(body: unknown): PayloadShape {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'unknown';
  const b = body as Record<string, unknown>;
  if (typeof b.appealDecision === 'string' && 'appealId' in b) return 'appeal';
  if (b.action && typeof b.action === 'object' && b.item && typeof b.item === 'object') return 'action';
  if (typeof b.id === 'string' && typeof b.typeId === 'string' && !('action' in b)) return 'dismiss';
  return 'unknown';
}

export type DecisionSource = 'moderator' | 'rule' | 'strikes';

export interface ModerationEvent {
  /** `Coop-Delivery-Id`, or body hash + receive time. */
  id: string;
  kind: 'action' | 'dismiss' | 'appeal';
  effect?: string;
  ref: EntityRef;
  creator?: EntityRef;
  by: DecisionSource;
  actor?: string;
  coopActionId?: string;
  policies: { id: string; name?: string }[];
  reason?: string;
  reports?: { reporter?: EntityRef; reason?: string }[];
  rules?: { id: string; name?: string }[];
  appeal?: { id: string; decision: 'accept' | 'reject'; by?: EntityRef };
  receivedAt: string;
  raw: unknown;
}

export interface NormalizeContext {
  /** Coop item → app ref, or null if the item type or id isn't ours. */
  toRef: (item: { id: string; typeId: string }) => EntityRef | null;
  /** Coop action id → effect, for actions created before `callbackUrlBody` carried it. */
  effectForAction?: (coopActionId: string) => string | undefined;
  eventId: string;
  receivedAt: Date;
}

/** One event shape for all three payloads. Returns null when the item isn't one of ours. */
export function normalizePayload(body: unknown, ctx: NormalizeContext): ModerationEvent | null {
  const shape = classifyPayload(body);
  const base = { id: ctx.eventId, receivedAt: ctx.receivedAt.toISOString(), raw: body };
  if (shape === 'action') {
    const p = body as CoopActionPayload;
    const ref = ctx.toRef(p.item);
    if (!ref) return null;
    const rules = p.rules ?? [];
    // Coop doesn't say who decided. A moderator's decision carries actorEmail; a rule's
    // carries the rules that fired; a strike threshold carries neither.
    const by: DecisionSource = p.actorEmail ? 'moderator' : rules.length ? 'rule' : 'strikes';
    const creator = p.creator ? (ctx.toRef(p.creator) ?? undefined) : undefined;
    return {
      ...base,
      kind: 'action',
      effect: p.custom?.tskit?.effect ?? ctx.effectForAction?.(p.action.id),
      ref,
      creator,
      by,
      actor: p.actorEmail,
      coopActionId: p.action.id,
      policies: (p.policies ?? []).map(({ id, name }) => ({ id, name })),
      reason: p.decisionReason ?? (typeof p.custom?.reason === 'string' ? p.custom.reason : undefined),
      reports: (p.custom?.reportHistory ?? []).map((r) => ({
        reporter: r.reporter ? (ctx.toRef(r.reporter) ?? undefined) : undefined,
        reason: r.reason,
      })),
      rules,
    };
  }
  if (shape === 'dismiss') {
    const p = body as CoopIgnorePayload;
    const ref = ctx.toRef(p);
    if (!ref) return null;
    return { ...base, kind: 'dismiss', ref, by: 'moderator', policies: [] };
  }
  if (shape === 'appeal') {
    const p = body as CoopAppealPayload;
    const ref = p.item ? ctx.toRef(p.item) : null;
    if (!ref) return null;
    return {
      ...base,
      kind: 'appeal',
      ref,
      by: 'moderator',
      policies: [],
      appeal: {
        id: p.appealId,
        decision: p.appealDecision === 'ACCEPT' ? 'accept' : 'reject',
        by: p.appealedBy ? (ctx.toRef(p.appealedBy) ?? undefined) : undefined,
      },
    };
  }
  return null;
}

export function bodyHash(rawBody: Uint8Array): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

/** Event id when Coop sends no `Coop-Delivery-Id`: body hash + receive time. */
export function eventIdFor(hash: string, receivedAt: number): string {
  return `${hash.slice(0, 24)}.${receivedAt.toString(36)}`;
}
