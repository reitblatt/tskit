import { AsyncLocalStorage } from 'node:async_hooks';
import { createPublicKey, type KeyObject } from 'node:crypto';

import {
  type ActionConfig,
  ConfigError,
  isAppealable,
  type Messages,
  type TrustSafetyConfig,
  userEntityKey,
  validateConfig,
} from './config.js';
import { CoopClient } from './coop.js';
import { type EntityData, type MediaUrlFn, refValueId, sameItemVersion, toCoopItem } from './items.js';
import { DEFAULT_MESSAGES, listNames, render } from './messages.js';
import { Outbox, type OutboxOptions } from './outbox.js';
import { type EntityRef, formatRef, fromCoopId, parseRef, ref as makeRef, toCoopId } from './refs.js';
import { loadState, stateFilePath, type TrustSafetyState } from './state.js';
import {
  type AppealRow,
  type EnforcementRow,
  newId,
  nextSeq,
  type NotificationRow,
  type OutboxRow,
  type ReportRow,
  type Storage,
  type WebhookEventRow,
  whenIdleThen,
} from './storage.js';
import {
  bodyHash,
  classifyPayload,
  type CoopIgnorePayload,
  eventIdFor,
  type ModerationEvent,
  normalizePayload,
  verifySignature,
} from './webhook.js';

export class TsError extends Error {
  override name = 'TsError';
  constructor(
    readonly code: 'invalid' | 'not_found' | 'forbidden' | 'self_report' | 'duplicate' | 'not_appealable' | 'suspended',
    message: string,
    readonly status = code === 'not_found' ? 404 : code === 'duplicate' ? 409 : code === 'forbidden' || code === 'suspended' ? 403 : 400,
  ) {
    super(message);
  }
}

export interface EffectContext {
  ref: EntityRef;
  effect: string;
  /** The webhook event that triggered it (absent for app-initiated reversals). */
  event?: ModerationEvent;
  /** The enforcement being reversed, for undo effects. */
  enforcement?: EnforcementRow;
  reversal: boolean;
  ts: AnyTrustSafety;
}

/** App-owned state change. Must be idempotent: Coop may deliver a decision twice. */
export type EffectHandler = (ctx: EffectContext) => unknown;

type MaybePromise<T> = T | Promise<T>;
export type Loader = (id: string) => MaybePromise<EntityData | null | undefined>;

export interface TrustSafetyOptions<M = undefined> {
  config: TrustSafetyConfig;
  /** Defaults to the state file next to the config (`.tskit/state.json`). */
  state?: TrustSafetyState;
  /** Where relative `stateFile` paths resolve. Default: cwd. */
  configDir?: string;
  storage: Storage;
  effects?: Record<string, EffectHandler>;
  /** Entity data by id, keyed by the config's field names. Ref fields hold app ids. */
  load: Record<string, Loader>;
  relations?: {
    /** Items in a thread, oldest first (comments on a post). Sent as report context. */
    thread?: (threadRef: EntityRef, entity: string) => MaybePromise<EntityRef[]>;
    /** A user's recent content. Sent as context when the user is reported. */
    byCreator?: (userRef: EntityRef) => MaybePromise<EntityRef[]>;
  };
  /** Display name of an entity in user-facing messages, e.g. `user: (u) => '@' + u.username`. */
  describe?: Record<string, (data: EntityData) => string | undefined>;
  /**
   * Whether a user may report an item: only what they can see. Required, so hidden items can't
   * be probed through the report API (a refused report answers like a missing item).
   */
  canReport: (input: { reporter: EntityRef; target: EntityRef; data: EntityData }) => MaybePromise<boolean>;
  /**
   * Whether a signed-in user other than the owner may learn an item's moderation state
   * (`GET /tskit/api/status/:ref`). Default: only the owner.
   */
  canView?: (input: { viewer: EntityRef; target: EntityRef; data: EntityData }) => MaybePromise<boolean>;
  /** URL Coop, HMA and moderators fetch a media field from. */
  mediaUrl?: MediaUrlFn;
  media?: (ts: AnyTrustSafety) => M;
  /** Override the REST client (tests). */
  coop?: Pick<CoopClient, 'submitItems' | 'submitReport' | 'submitAppeal'>;
  outbox?: Pick<OutboxOptions, 'backoffMs' | 'maxAttempts'> & { intervalMs?: number; autoStart?: boolean };
  /**
   * How long stored webhook deliveries (signed bodies, replayable) and delivered outbox rows are
   * kept. Pruned hourly while the outbox runs, or with `ts.prune()`. Default 7 days each: longer
   * than Coop's webhook retries (24 h), so `Coop-Delivery-Id` dedupe still sees the first attempt.
   */
  retention?: { webhookEventsMs?: number; deliveredOutboxMs?: number };
  /**
   * How long a library write waits for an app transaction open on the shared storage connection
   * before failing with `StorageBusyError` (a webhook then answers 500 and Coop retries). Default 5000.
   */
  busyTimeoutMs?: number;
  log?: Pick<Console, 'info' | 'warn' | 'error'>;
}

const DAY_MS = 24 * 3600 * 1000;

export interface MediaHooks {
  /** Add the item's media to an HMA bank (`bank:` actions). */
  addToBank?: (bankKey: string, ref: EntityRef) => Promise<{ id?: number | string } | unknown>;
  /** Take banked content out again (an appeal reversed the decision that banked it). */
  removeFromBank?: (bankKey: string, contentId: number | string) => Promise<unknown>;
}

const GATE_LABELS: Record<string, string> = { 'gate:block': 'Blocked on upload', 'gate:hold': 'Held for review on upload' };

export interface EnforcementView {
  id: string;
  ref: string;
  entity: string;
  effect: string;
  label: string;
  state: string | null;
  policies: string[];
  reason: string | null;
  by: EnforcementRow['by'];
  createdAt: string;
  reversedAt: string | null;
  appeal: { id: string; status: AppealRow['status'] } | null;
  canAppeal: boolean;
}

export interface ReportView {
  id: string;
  target: string;
  entity: string;
  policy: string;
  policyLabel: string;
  details: string;
  status: ReportRow['status'];
  resolution: ReportRow['resolution'];
  statusLabel: string;
  createdAt: string;
}

export interface StatusView {
  ref: string;
  state: string;
  enforcements: EnforcementView[];
}

export interface AccountView {
  user: { id: string };
  active: boolean;
  suspension: { enforcementId: string; policies: string[] } | null;
  unread: number;
}

export interface TrustSafetyEvents {
  'decision.applied': { event: ModerationEvent; ref: EntityRef; enforcement: EnforcementRow; isNew: boolean };
  'report.resolved': { report: ReportRow; event: ModerationEvent };
  'appeal.decided': { appeal: AppealRow; enforcement: EnforcementRow; event: ModerationEvent };
  'webhook.rejected': { reason: string; signature?: string };
  /**
   * A signed, valid body answered 200 but not acted on, or only partly: an Ignore for an older
   * version dismisses only what came before the next version (see the design's replay and ordering rules).
   */
  'webhook.refused': { event: ModerationEvent; reason: string; eventId: string; deliveryId: string | null };
  'notification.created': { notification: NotificationRow };
  'outbox.parked': { row: OutboxRow; error: Error };
}

export interface WebhookResult {
  status: number;
  body: { ok?: boolean; duplicate?: boolean; outcome?: string; eventId?: string; error?: string };
}

const nowIso = () => new Date().toISOString();
/** Outcome prefix for a delivery that repeats one already applied (answered `duplicate: true`). */
const DUPLICATE = 'duplicate';
// Rows written before `seq` existed fall back to their timestamps (`nextSeq()` is ms × 1000).
const seqOf = (e: EnforcementRow) => e.seq ?? Date.parse(e.createdAt) * 1000;
const reversedSeqOf = (e: EnforcementRow) => (e.reversedAt ? (e.reversedSeq ?? Date.parse(e.reversedAt) * 1000) : Infinity);

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- plugins and effects accept any media type
export type AnyTrustSafety = TrustSafety<any>;

export class TrustSafety<M = undefined> {
  readonly config: TrustSafetyConfig;
  readonly state: TrustSafetyState;
  readonly storage: Storage;
  readonly outbox: Outbox;
  readonly media: M;
  readonly userEntity: string;
  readonly messages: Messages;
  readonly #o: TrustSafetyOptions<M>;
  readonly #coop: NonNullable<TrustSafetyOptions['coop']>;
  readonly #publicKey: KeyObject;
  readonly #entityByTypeId: Map<string, string>;
  readonly #effectByActionId: Map<string, string>;
  readonly #listeners = new Map<string, Set<(payload: never) => unknown>>();
  readonly #inFlight = new Map<string, { deliveryId: string | null; run: Promise<WebhookResult> }>();
  /** Set while an effect handler runs: item versions it submits are the library's, not the app's. */
  readonly #inEffect = new AsyncLocalStorage<true>();
  readonly #log: Pick<Console, 'info' | 'warn' | 'error'>;
  #pruneTimer: NodeJS.Timeout | undefined;

  constructor(opts: TrustSafetyOptions<M>) {
    validateConfig(opts.config);
    if (opts.busyTimeoutMs !== undefined && !(Number.isFinite(opts.busyTimeoutMs) && opts.busyTimeoutMs > 0)) {
      throw new ConfigError(`busyTimeoutMs must be a positive number of milliseconds (got ${String(opts.busyTimeoutMs)})`);
    }
    if (typeof opts.canReport !== 'function') {
      throw new ConfigError('canReport is required: return whether the reporter can see the item (e.g. `({ data }) => !data.hidden`)');
    }
    // Reversals and chained effects only exist to be run: a typo would silently do nothing.
    const named = [
      ...Object.entries(opts.config.actions).flatMap(([key, a]) => [
        ...(a.undo ? [[`actions.${key}.undo`, a.undo]] : []),
        ...(a.then ? [[`actions.${key}.then`, a.then]] : []),
      ]),
      ...(opts.config.media?.gate?.release ? [['media.gate.release', opts.config.media.gate.release]] : []),
    ];
    const missing = named.filter(([, effect]) => typeof opts.effects?.[effect!] !== 'function');
    if (missing.length) {
      throw new ConfigError(`no effect handler for: ${missing.map(([where, effect]) => `${where} '${effect}'`).join(', ')}`);
    }
    this.#o = opts;
    this.config = opts.config;
    this.state = opts.state ?? loadState(stateFilePath(opts.config, opts.configDir));
    this.storage = opts.storage;
    this.userEntity = userEntityKey(opts.config);
    this.messages = { ...DEFAULT_MESSAGES, ...opts.config.notifications?.messages };
    this.#log = opts.log ?? console;
    this.#publicKey = createPublicKey(this.state.publicSigningKey);
    this.#entityByTypeId = new Map(Object.entries(this.state.itemTypes).map(([entity, typeId]) => [typeId, entity]));
    this.#effectByActionId = new Map(Object.entries(this.state.actions).map(([effect, id]) => [id, effect]));
    if (opts.coop) this.#coop = opts.coop;
    else {
      if (!opts.config.coop.apiKey) throw new Error('coop.apiKey is required (COOP_API_KEY)');
      this.#coop = new CoopClient({ url: opts.config.coop.url, apiKey: opts.config.coop.apiKey });
    }
    this.outbox = new Outbox({
      storage: this.storage,
      backoffMs: opts.outbox?.backoffMs,
      maxAttempts: opts.outbox?.maxAttempts,
      busyTimeoutMs: opts.busyTimeoutMs,
      log: this.#log,
      send: (row) => this.#send(row),
      onDelivered: (row, res) => this.#onDelivered(row, res),
      onParked: (row, error) => this.#onParked(row, error),
    });
    this.media = (opts.media?.(this) ?? undefined) as M;
    if (opts.outbox?.autoStart !== false) {
      this.outbox.start(opts.outbox?.intervalMs);
      this.#pruneTimer = setInterval(() => this.prune().catch((e) => this.#log.warn('[tskit] prune failed', e)), 3600_000);
      this.#pruneTimer.unref();
    }
  }

  /** A library write in its own transaction, never inside one the app holds open across an await. */
  #write<R>(fn: () => R): Promise<R> {
    return whenIdleThen(this.storage, () => this.storage.transaction(fn), this.#o.busyTimeoutMs);
  }

  // ---------------------------------------------------------------- refs and data

  ref<E extends string>(entity: E, id: string): EntityRef<E> {
    if (!this.config.entities[entity]) throw new TsError('invalid', `unknown entity '${entity}'`);
    return makeRef(entity, id);
  }

  parseRef(s: string): EntityRef | null {
    const r = parseRef(s);
    return r && this.config.entities[r.entity] ? r : null;
  }

  /** Coop item → app ref, or null if it isn't one of this app's items. */
  fromCoopItem(item: { id: string; typeId: string }): EntityRef | null {
    const entity = this.#entityByTypeId.get(item.typeId);
    const id = fromCoopId(this.config.idPrefix, item.id);
    return entity && id ? makeRef(entity, id) : null;
  }

  coopItemId(ref: EntityRef): { id: string; typeId: string } {
    return { id: toCoopId(this.config.idPrefix, ref.id), typeId: this.state.itemTypes[ref.entity]! };
  }

  async load(ref: EntityRef): Promise<EntityData | null> {
    const loader = this.#o.load[ref.entity];
    if (!loader) throw new Error(`no load.${ref.entity}() configured`);
    return (await loader(ref.id)) ?? null;
  }

  async toCoopItem(ref: EntityRef, data?: EntityData | null) {
    const d = data ?? (await this.load(ref));
    return d ? toCoopItem(this.config, this.state, ref, d, this.#o.mediaUrl) : null;
  }

  /** App id of the user an item belongs to (the user themself for user entities). */
  async ownerOf(ref: EntityRef, data?: EntityData | null): Promise<string | null> {
    const entity = this.config.entities[ref.entity]!;
    if (entity.kind === 'user') return ref.id;
    const field = entity.roles?.creatorId;
    const d = data === undefined ? await this.load(ref) : data;
    return field && d ? refValueId(d[field]) : null;
  }

  // ---------------------------------------------------------------- outbound

  /**
   * Send the item's current state to Coop (create, edit, delete). Synchronous: the outbox row is
   * written on the storage connection before this returns, so called inside the app's transaction
   * it commits or rolls back with the app's own write, and every failure (unknown entity, missing
   * field, storage error) throws here and rolls that transaction back. Delivery starts only once
   * no transaction is open on the connection. Needs `data` or a synchronous `load` for the entity.
   */
  submit(ref: EntityRef, data?: EntityData): void {
    if (!this.config.entities[ref.entity]) throw new TsError('invalid', `unknown entity '${ref.entity}'`);
    let d: EntityData | null | undefined = data;
    if (!d) {
      const loader = this.#o.load[ref.entity];
      if (!loader) throw new Error(`no load.${ref.entity}() configured`);
      const loaded = loader(ref.id);
      if (loaded && typeof (loaded as Promise<unknown>).then === 'function') {
        throw new TypeError(`load.${ref.entity}() is async: pass the item's data, ts.submit(ref, data), so the write stays in your transaction`);
      }
      d = loaded as EntityData | null | undefined;
    }
    if (!d) throw new TsError('not_found', `${formatRef(ref)} did not load: nothing to submit`);
    const item = toCoopItem(this.config, this.state, ref, d, this.#o.mediaUrl);
    this.outbox.enqueue('item', `item:${formatRef(ref)}`, { items: [item] }, formatRef(ref), { byEffect: this.#inEffect.getStore() === true });
    this.outbox.kick();
  }

  policyList(): { key: string; label: string; name: string }[] {
    return Object.entries(this.config.policies).map(([key, p]) => ({ key, name: p.name, label: p.userText ?? p.name }));
  }

  async report(input: { reporter: EntityRef; target: EntityRef; policy: string; details?: string; context?: 'auto' | 'none' }): Promise<ReportRow> {
    const { reporter, target } = input;
    if (reporter.entity !== this.userEntity) throw new TsError('invalid', 'reporter must be a user');
    if (!this.config.entities[target.entity]) throw new TsError('invalid', `unknown entity '${target.entity}'`);
    const policy = this.config.policies[input.policy];
    const policyId = this.state.policies[input.policy];
    if (!policy || !policyId) throw new TsError('invalid', 'Pick a reason');
    if (!this.isActive(reporter)) throw new TsError('suspended', 'Your account is suspended.');
    const data = await this.load(target);
    if (!data || (this.#o.canReport && !(await this.#o.canReport({ reporter, target, data })))) {
      throw new TsError('not_found', 'Nothing to report.');
    }
    if ((await this.ownerOf(target, data)) === reporter.id) throw new TsError('self_report', 'You cannot report yourself.');
    const targetKey = formatRef(target);
    const assertNotOpen = () => {
      const open = this.storage
        .find('tskit_reports', { reporter: reporter.id, target: targetKey })
        .find((r) => r.status === 'pending' || r.status === 'submitted');
      if (open) throw new TsError('duplicate', 'You already reported this; it is under review.');
    };
    assertNotOpen();

    const details = (input.details ?? '').trim().slice(0, 1000);
    const report: ReportRow = {
      id: newId('rep'),
      reporter: reporter.id,
      target: targetKey,
      policy: input.policy,
      details,
      status: 'pending',
      coopReportId: null,
      resolution: null,
      createdAt: nowIso(),
      resolvedAt: null,
    };
    // Snapshot now: the moderator should see what the reporter saw.
    const payload = {
      reporter: { kind: 'user', ...this.coopItemId(reporter) },
      reportedAt: report.createdAt,
      reportedForReason: { policyId, reason: details || undefined },
      reportedItem: await this.toCoopItem(target, data),
      ...(input.context === 'none' ? {} : await this.#reportContext(target, data)),
    };
    // Checked again in the same transaction as the insert: a concurrent report passed the first check too.
    await this.#write(() => {
      assertNotOpen();
      this.storage.insert('tskit_reports', report);
      this.outbox.enqueue('report', `report:${report.id}`, payload, report.id);
    });
    this.outbox.kick();
    return report;
  }

  async #reportContext(target: EntityRef, data: EntityData) {
    const entity = this.config.entities[target.entity]!;
    const fields = Object.fromEntries(Object.entries(entity.fields).map(([k, v]) => [k, String(typeof v === 'string' ? v : v.type)]));
    const refOf = (field: string | undefined): EntityRef | null => {
      if (!field || data[field] == null) return null;
      const to = fields[field]!.replace(/!$/, '').replace(/^ref:/, '');
      return makeRef(to, refValueId(data[field])!);
    };
    const items = async (refs: EntityRef[]) =>
      (await Promise.all(refs.map((r) => this.toCoopItem(r)))).filter((i): i is NonNullable<typeof i> => Boolean(i));
    const isContent = (r: EntityRef) => this.config.entities[r.entity]?.kind === 'content';

    if (entity.kind === 'user') {
      // Coop drops non-CONTENT additionalItems from review jobs (R8), so only content goes here.
      const recent = ((await this.#o.relations?.byCreator?.(target)) ?? []).filter(isContent);
      return recent.length ? { additionalItems: await items(recent) } : {};
    }
    const context: Record<string, unknown> = {};
    const additional: EntityRef[] = [];
    const threadRef = refOf(entity.roles?.threadId);
    if (threadRef) {
      const thread = (await this.#o.relations?.thread?.(threadRef, target.entity)) ?? [];
      if (thread.length) {
        context.reportedItemThread = await items(thread);
        context.reportedItemsInThread = [this.coopItemId(target)];
      }
      if (isContent(threadRef)) additional.push(threadRef);
    }
    const parentRef = refOf(entity.roles?.parentId);
    if (parentRef && isContent(parentRef)) additional.push(parentRef);
    if (additional.length) context.additionalItems = await items(additional);
    return context;
  }

  async appeal(input: { user: EntityRef; enforcementId: string; reason: string }): Promise<AppealRow> {
    const enforcement = this.storage.get('tskit_enforcements', input.enforcementId);
    if (!enforcement || enforcement.subject !== input.user.id) throw new TsError('not_found', 'Nothing to appeal.');
    if (!enforcement.appealable || enforcement.reversedAt) throw new TsError('not_appealable', 'This decision cannot be appealed.');
    const assertNotAppealed = () => {
      if (this.storage.find('tskit_appeals', { enforcementId: enforcement.id }).length) {
        throw new TsError('duplicate', 'You already appealed this decision.');
      }
    };
    assertNotAppealed();
    const reason = (input.reason ?? '').trim().slice(0, 2000);
    if (!reason) throw new TsError('invalid', 'Please explain your appeal');
    const appeal: AppealRow = {
      id: newId('apl'),
      enforcementId: enforcement.id,
      user: input.user.id,
      reason,
      status: 'pending',
      createdAt: nowIso(),
      decidedAt: null,
    };
    const ref = parseRef(enforcement.ref)!;
    const payload = {
      appealId: appeal.id,
      appealedBy: this.coopItemId(input.user),
      appealedAt: appeal.createdAt,
      actionedItem: (await this.toCoopItem(ref)) ?? this.coopItemId(ref),
      actionsTaken: [enforcement.coopActionId],
      appealReason: reason,
      violatingPolicies: enforcement.policies.map((p) => ({ id: p.id })),
    };
    await this.#write(() => {
      assertNotAppealed();
      this.storage.insert('tskit_appeals', appeal);
      this.outbox.enqueue('appeal', `appeal:${appeal.id}`, payload, appeal.id);
    });
    this.outbox.kick();
    return appeal;
  }

  #send(row: OutboxRow): Promise<unknown> {
    const p = row.payload as { items?: unknown[] };
    if (row.kind === 'item') return this.#coop.submitItems(p.items as never);
    if (row.kind === 'report') return this.#coop.submitReport(row.payload);
    return this.#coop.submitAppeal(row.payload);
  }

  #onDelivered(row: OutboxRow, res: unknown): void {
    if (row.kind === 'report' && row.refId) {
      const r = this.storage.get('tskit_reports', row.refId);
      if (r?.status === 'pending') {
        this.storage.update('tskit_reports', r.id, { status: 'submitted', coopReportId: (res as { reportId?: string })?.reportId ?? null });
      }
    }
    if (row.kind === 'appeal' && row.refId) {
      const a = this.storage.get('tskit_appeals', row.refId);
      if (a?.status === 'pending') this.storage.update('tskit_appeals', a.id, { status: 'submitted' });
    }
  }

  #onParked(row: OutboxRow, error: Error): void {
    if (row.kind === 'report' && row.refId) this.storage.update('tskit_reports', row.refId, { status: 'failed' });
    if (row.kind === 'appeal' && row.refId) this.storage.update('tskit_appeals', row.refId, { status: 'failed' });
    this.#emit('outbox.parked', { row, error });
  }

  // ---------------------------------------------------------------- inbound

  /**
   * Verify → dedupe → classify → normalize → replay and ordering guards → effects. Framework-agnostic.
   * `deliveryId` is Coop's `Coop-Delivery-Id` header (same on every retry of a delivery), when sent.
   */
  async handleWebhook(input: { rawBody: Uint8Array; signature?: string | null; deliveryId?: string | null }): Promise<WebhookResult> {
    const raw = input.rawBody ?? new Uint8Array();
    if (!verifySignature(this.#publicKey, raw, input.signature)) {
      this.#emit('webhook.rejected', { reason: input.signature ? 'invalid signature' : 'missing signature', signature: input.signature ?? undefined });
      this.#log.warn(`[tskit webhook] rejected: ${input.signature ? 'invalid' : 'missing'} signature`);
      return { status: 401, body: { error: 'invalid signature' } };
    }
    const hash = bodyHash(raw);
    const deliveryId = typeof input.deliveryId === 'string' && input.deliveryId.trim() ? input.deliveryId.trim().slice(0, 200) : null;
    // One body at a time: copies of it (a retry, a replay, the same decision under another
    // delivery id) are judged against the first copy's outcome, never alongside it.
    for (let first = this.#inFlight.get(hash); first; first = this.#inFlight.get(hash)) {
      if (first.deliveryId === deliveryId) {
        // The original's answer: a duplicate of a delivery that fails must fail too, so Coop retries it.
        const result = await first.run;
        return result.status === 200 ? { status: 200, body: { ...result.body, duplicate: true } } : result;
      }
      await first.run.catch(() => {});
    }
    const run = this.#processWebhook(raw, hash, input.signature!, deliveryId);
    this.#inFlight.set(hash, { deliveryId, run });
    try {
      return await run;
    } finally {
      this.#inFlight.delete(hash);
      this.outbox.kick();
    }
  }

  async #processWebhook(raw: Uint8Array, hash: string, signature: string, deliveryId: string | null): Promise<WebhookResult> {
    let body: unknown;
    try {
      body = JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch {
      return { status: 400, body: { error: 'invalid JSON' } };
    }
    const receivedAt = Date.now();
    const eventId = deliveryId ?? eventIdFor(hash, receivedAt);
    const event = normalizePayload(body, {
      toRef: (item) => this.fromCoopItem(item),
      effectForAction: (id) => this.#effectByActionId.get(id),
      eventId,
      receivedAt: new Date(receivedAt),
    });
    const row: WebhookEventRow = {
      id: newId('wh'),
      eventId,
      hash,
      deliveryId,
      kind: event ? `${event.kind}${event.effect ? `:${event.effect}` : ''}` : classifyPayload(body),
      ref: event ? formatRef(event.ref) : null,
      body: Buffer.from(raw).toString('utf8'),
      signature,
      receivedAt,
      processedAt: null,
      outcome: null,
      error: null,
      banked: null,
    };
    let stored = false;
    try {
      // Exact dedupe by delivery id and body: the id header isn't signed, so on its own it can't
      // make a different body a duplicate. Without an id there is no window: Ignore bodies
      // legitimately repeat byte for byte, and the ledger makes actions and appeals idempotent.
      const seen = await this.#write(() => {
        const sameId = deliveryId ? this.storage.find('tskit_webhook_events', { deliveryId }).filter((e) => e.outcome !== null && e.error === null) : [];
        const done = sameId.find((e) => e.hash === hash);
        if (!done) this.storage.insert('tskit_webhook_events', row);
        return { done, reused: sameId.length > 0 };
      });
      if (seen.done) return { status: 200, body: { ok: true, duplicate: true, eventId: seen.done.eventId } };
      stored = true;
      if (seen.reused) this.#log.warn(`[tskit webhook] delivery id ${deliveryId} was already used for a different body; processing this one on its own`);
      // 200 for no-ops and items that aren't ours: Coop never retries 4xx, and a deleted item is final.
      const outcome = event ? await this.#dispatch(event, row) : 'ignored: not an item of this app';
      await this.#write(() => this.storage.update('tskit_webhook_events', row.id, { processedAt: Date.now(), outcome }));
      this.#log.info(`[tskit webhook] ${row.kind} ${row.ref ?? ''}: ${outcome}`);
      return { status: 200, body: { ok: true, outcome, eventId, ...(outcome.startsWith(DUPLICATE) ? { duplicate: true } : {}) } };
    } catch (e) {
      if (stored) await this.#write(() => this.storage.update('tskit_webhook_events', row.id, { error: String((e as Error)?.stack ?? e) })).catch(() => {});
      this.#log.error(`[tskit webhook] ${row.kind} ${row.ref ?? ''} failed`, e);
      // 5xx so Coop retries.
      return { status: 500, body: { error: 'processing failed' } };
    }
  }

  #dispatch(event: ModerationEvent, row: WebhookEventRow): Promise<string> {
    if (event.kind === 'action') return this.#applyAction(event, row);
    if (event.kind === 'dismiss') return this.#applyDismiss(event, row);
    return this.#applyAppeal(event);
  }

  async #runEffect(effect: string, ctx: Omit<EffectContext, 'effect' | 'ts'>): Promise<void> {
    const handler = this.#o.effects?.[effect];
    if (!handler) return;
    // App code on the shared connection: don't let it run inside another request's open transaction.
    await whenIdleThen(this.storage, () => this.#inEffect.run(true, () => handler({ ...ctx, effect, ts: this })), this.#o.busyTimeoutMs);
  }

  /**
   * Strike thresholds and author actions name the content item; act on its creator when the action
   * is for users. Null when it's for users but no user can be found.
   */
  async #targetFor(action: ActionConfig, event: ModerationEvent): Promise<EntityRef | null> {
    const forCreator = action.target === 'creator' || !action.on.includes(event.ref.entity);
    if (forCreator && action.on.includes(this.userEntity) && this.config.entities[event.ref.entity]?.kind === 'content') {
      if (event.creator?.entity === this.userEntity) return event.creator;
      // Coop's creator lookup is best-effort; the item's creatorId role knows too.
      const owner = await this.ownerOf(event.ref).catch(() => null);
      return owner ? makeRef(this.userEntity, owner) : null;
    }
    if (action.on.includes(event.ref.entity)) return event.ref;
    if (event.creator && action.on.includes(event.creator.entity)) return event.creator;
    return event.ref;
  }

  #ignoreAsDeleted(ref: EntityRef, data: EntityData): boolean {
    const entity = this.config.entities[ref.entity];
    const field = entity?.roles?.isDeleted;
    return entity?.whenDeleted === 'ignore' && Boolean(field && data[field]);
  }

  #active(refKey: string): EnforcementRow[] {
    return this.storage.find('tskit_enforcements', { ref: refKey, reversedAt: null }, { orderBy: 'createdAt' });
  }

  /**
   * The item's latest version Coop may have: delivered, or handed to Coop at least once (Coop
   * can run rules on it before answering). Undefined if none is known.
   */
  #lastSubmitted(ref: EntityRef): OutboxRow | undefined {
    return this.outbox.lastSent(`item:${formatRef(ref)}`);
  }

  /**
   * For an Ignore about an older version of the item than the latest Coop may have: the sequence
   * numbers of that version's submission (`version`, -Infinity if it is no longer stored) and of
   * the next one (`next`). Null when it is about the latest version, or no version is known.
   */
  #olderVersion(event: ModerationEvent, refKey: string): { version: number; next: number } | null {
    // The Ignore can be about any version Coop has, one an effect submitted included (a report on a
    // suspended user). Only versions the app submitted after it are newer: versions submitted by
    // effects (a suspension setting `suspended`) aren't news to a moderator.
    const versions = this.outbox.sentRows(`item:${refKey}`);
    const coopData = (event.raw as CoopIgnorePayload | undefined)?.data;
    const about = versions.findIndex((v) => this.#isVersion(event.ref, v, coopData));
    // Newest first: newer versions come before the Ignore's in the list.
    const newer = (about >= 0 ? versions.slice(0, about) : versions).filter((v) => !v.byEffect);
    if (!newer.length) return null;
    return about >= 0 ? { version: versions[about]!.seq, next: newer.at(-1)!.seq } : { version: -Infinity, next: newer[0]!.seq };
  }

  /**
   * Whether `coopData` (item data from an Ignore body) is the version in outbox row `row`. Whether
   * the owner deleted the item doesn't make a new version: the moderator judged the same content.
   */
  #isVersion(ref: EntityRef, row: OutboxRow, coopData: unknown): boolean {
    const entity = this.config.entities[ref.entity]!;
    const sent = (row.payload as { items?: { data?: EntityData }[] } | undefined)?.items?.[0]?.data;
    if (!sent || !coopData || typeof coopData !== 'object') return true;
    const deleted = entity.roles?.isDeleted;
    return sameItemVersion(entity, sent, coopData as EntityData, new Set(deleted ? [deleted] : []));
  }

  /** A signed body that is not acted on, so operators can see it (it is still answered 200). */
  #refuse(event: ModerationEvent, row: WebhookEventRow, reason: string): string {
    this.#emit('webhook.refused', { event, reason, eventId: row.eventId, deliveryId: row.deliveryId ?? null });
    this.#log.warn(`[tskit webhook] refused ${row.kind} ${row.ref ?? ''}: ${reason}`);
    return `ignored: ${reason}`;
  }

  #reverse(e: EnforcementRow): void {
    this.storage.update('tskit_enforcements', e.id, { reversedAt: nowIso(), reversedSeq: nextSeq() });
  }

  /**
   * A retry of a delivery that failed after banking reuses that content instead of banking a
   * second copy. Only a retry: a failed copy that no later copy has processed, and never content an
   * appeal or reversal took out of the bank since.
   */
  #bankedByFailedAttempt(row: WebhookEventRow, refKey: string): EnforcementRow['banked'] {
    const copies = this.storage.find('tskit_webhook_events', { hash: row.hash }).filter((e) => e.id !== row.id);
    const unbanked = this.storage.find('tskit_enforcements', { ref: refKey }).filter((e) => e.reversedAt && e.banked);
    const failed = copies
      .filter((e) => e.error !== null && e.banked)
      .filter((e) => !copies.some((c) => c.error === null && c.outcome !== null && c.receivedAt >= e.receivedAt))
      .filter((e) => !unbanked.some((u) => u.banked!.bank === e.banked!.bank && u.banked!.contentId === e.banked!.contentId))
      .sort((a, b) => b.receivedAt - a.receivedAt);
    return failed[0]?.banked ?? null;
  }

  #isProvisional(e: EnforcementRow): boolean {
    return e.by === 'gate' || Boolean(this.config.actions[e.effect]?.review);
  }

  async #applyAction(event: ModerationEvent, row: WebhookEventRow): Promise<string> {
    const effect = event.effect;
    const action = effect ? this.config.actions[effect] : undefined;
    if (!effect || !action) return `ignored: unknown effect ${effect ?? '(none)'}`;
    const target = await this.#targetFor(action, event);
    if (!target) return `ignored: ${effect} is for users, and neither Coop nor the item names one`;
    const refKey = formatRef(target);
    const submitted = this.#lastSubmitted(event.ref)?.seq ?? 0;

    // A byte-identical body is the same decision (a retry, or a replay: Coop's signature has no timestamp).
    const same = this.storage.find('tskit_enforcements', { ref: refKey }).filter((e) => e.eventHashes?.includes(row.hash));
    if (same.some((e) => !e.reversedAt)) return `${DUPLICATE}: already applied ${effect}`;
    // Rules fire once per submitted version, so a rule's body (it names the rules that fired)
    // re-applied after it was reversed (on appeal, by a dismiss, by a later decision) needs a newer
    // version of the item. Anything else can legitimately be decided again on an unchanged item
    // with a byte-identical body: a moderator, a REST /actions call with an API key (no
    // actorEmail), a strike threshold (Coop's body for it looks the same as an API call). Those are
    // applied (the replay risk is in the design, R3).
    if (event.by === 'rule' && same.length && !same.some((e) => submitted > reversedSeqOf(e))) {
      return this.#refuse(event, row, 'this decision was reversed');
    }

    // Coop sends no ordering information. A rule hit on a version of the item that a moderator
    // has since ruled on must not override them; a hit on a version submitted after their
    // decision is news, and applies.
    if (event.by === 'rule') {
      const decided = this.#active(refKey).filter((e) => e.by === 'moderator');
      if (decided.length && !decided.every((e) => submitted > seqOf(e))) return this.#refuse(event, row, 'moderator decision stands');
    }
    const data = await this.load(target);
    if (!data) return 'ignored: unknown item';
    if (this.#ignoreAsDeleted(target, data)) return 'ignored: deleted by its owner';
    const active = this.#active(refKey);
    const existing = action.state || action.undo ? active.find((e) => e.effect === effect) : undefined;
    // The gate already told the owner; Coop's rules matching the same bank shouldn't tell them again.
    const gated = event.by !== 'moderator' && active.some((e) => e.by === 'gate');
    const subject =
      this.config.entities[target.entity]!.kind === 'user'
        ? target.id
        : (event.creator?.entity === this.userEntity ? event.creator.id : null) ?? (await this.ownerOf(target, data));

    let banked: EnforcementRow['banked'] = existing?.banked ?? null;
    if (action.bank && !banked) {
      banked = this.#bankedByFailedAttempt(row, refKey);
      if (!banked) {
        const addToBank = (this.media as MediaHooks | undefined)?.addToBank;
        if (!addToBank) throw new Error(`action '${effect}' banks media but no media plugin is configured`);
        const res = (await addToBank(action.bank, target)) as { id?: number | string } | undefined;
        banked = { bank: action.bank, contentId: res?.id ?? null };
        await this.#write(() => this.storage.update('tskit_webhook_events', row.id, { banked }));
      }
    }
    await this.#runEffect(effect, { ref: target, event, reversal: false });
    if (action.then) await this.#runEffect(action.then, { ref: target, event, reversal: false });

    const enforcement: EnforcementRow = existing ?? {
      id: newId('enf'),
      ref: refKey,
      effect,
      coopActionId: event.coopActionId ?? null,
      policies: event.policies,
      by: event.by,
      actor: event.actor ?? null,
      reason: event.reason ?? null,
      subject,
      state: action.state ?? null,
      appealable: isAppealable(action),
      banked,
      eventHashes: [row.hash],
      createdAt: nowIso(),
      reversedAt: null,
      seq: nextSeq(),
      reversedSeq: null,
    };
    const policies = this.#policyNames(event.policies);
    const notice =
      !existing && !gated && subject && action.message !== false
        ? render(action.message ?? this.messages.decision, {
            actor: event.by === 'moderator' ? this.messages.actorModerator : this.messages.actorAutomated,
            target: await this.#describe(target, 'own', data),
            policies,
          }) + (enforcement.appealable ? ` ${this.messages.appealHint}` : '')
        : null;
    const reported = await this.#describe(target, 'other', data);

    const resolved = await this.#write(() => {
      for (const e of this.#active(refKey)) {
        if (e.id === existing?.id) continue;
        // Holds (the upload gate, review actions) are provisional: a moderator's decision replaces them.
        const superseded = event.by === 'moderator' && !action.review && this.#isProvisional(e);
        if (superseded || this.config.actions[e.effect]?.undo === effect) this.#reverse(e);
      }
      if (existing) this.storage.update('tskit_enforcements', existing.id, { eventHashes: [...(existing.eventHashes ?? []), row.hash] });
      else this.storage.insert('tskit_enforcements', enforcement);
      if (notice) this.notify(makeRef(this.userEntity, subject!), { kind: effect, message: notice, link: enforcement.appealable ? this.#links.appeal : null, ref: refKey });
      // A review hold sends the item to moderators; their decision resolves the reports.
      return action.review ? [] : this.#resolveReports(refKey, 'actioned', render(this.messages.reportActioned, { reported, policies }));
    });
    this.#emit('decision.applied', { event, ref: target, enforcement, isNew: !existing });
    for (const report of resolved) this.#emit('report.resolved', { report, event });
    if (existing) return `already applied ${effect}`;
    return `applied ${effect}${banked ? `; banked in ${banked.bank}` : ''}${gated && subject && action.message !== false ? '; owner already notified by the gate' : ''}`;
  }

  async #applyDismiss(event: ModerationEvent, row: WebhookEventRow): Promise<string> {
    const refKey = formatRef(event.ref);
    const data = await this.load(event.ref);
    // Coop's Ignore body carries the item data the job was about. If the item changed since, the
    // moderator ignored an older version (or the body is replayed): leave what is about newer
    // versions (holds and reports after the next version was submitted, rules on them) alone.
    const stale = this.#olderVersion(event, refKey);
    const newer = stale?.next ?? null;
    // A dismiss lifts review holds (photos: "Ignore" on a held photo publishes it). A gate block
    // is a known-bad match, not a hold: dismissing a job about the item doesn't publish it.
    const holds = this.#active(refKey)
      .filter((e) => this.config.actions[e.effect]?.review || (e.by === 'gate' && e.effect === 'gate:hold'))
      // The gate checks a version before it is submitted, so a gate hold is about the version
      // submitted after it: lifted only if that is the Ignore's version or older.
      .filter((e) => !stale || seqOf(e) < (e.by === 'gate' ? stale.version : stale.next));
    for (const hold of holds) {
      const undo = hold.by === 'gate' ? this.config.media?.gate?.release : this.config.actions[hold.effect]?.undo;
      if (undo && data) await this.#runEffect(undo, { ref: event.ref, event, enforcement: hold, reversal: true });
    }
    const reported = await this.#describe(event.ref, 'other', data);
    const owner = holds.find((h) => h.subject)?.subject ?? null;
    const released = owner && data ? render(this.messages.released, { target: await this.#describe(event.ref, 'own', data) }) : null;
    const resolved = await this.#write(() => {
      for (const hold of holds) this.#reverse(hold);
      if (released) this.notify(makeRef(this.userEntity, owner!), { kind: 'released', message: released, ref: refKey });
      if (newer !== null) return this.#resolveReports(refKey, 'no_violation', render(this.messages.reportDismissed, { reported }), newer);
      this.storage.insert('tskit_enforcements', {
        id: newId('enf'),
        ref: refKey,
        effect: 'dismiss',
        coopActionId: null,
        policies: [],
        by: 'moderator',
        actor: null,
        reason: null,
        subject: null,
        state: null,
        appealable: false,
        createdAt: nowIso(),
        reversedAt: null,
        seq: nextSeq(),
        reversedSeq: null,
      });
      return this.#resolveReports(refKey, 'no_violation', render(this.messages.reportDismissed, { reported }));
    });
    for (const report of resolved) this.#emit('report.resolved', { report, event });
    // Once its writes are done: a failed attempt (500, retried) doesn't report it again.
    if (newer !== null) this.#refuse(event, row, 'Ignore is for an older version of the item; only what came before the next version is dismissed');
    return `dismissed${newer !== null ? ' an older version' : ''}; resolved ${resolved.length} report(s)${holds.length ? `; lifted ${holds.length} hold(s)` : ''}`;
  }

  async #applyAppeal(event: ModerationEvent): Promise<string> {
    // Idempotent through the ledger: a retried or replayed appeal decision finds the appeal decided.
    const appeal = this.storage.get('tskit_appeals', event.appeal!.id);
    if (!appeal) return 'ignored: unknown appeal';
    if (appeal.status === 'accepted' || appeal.status === 'rejected') return `already ${appeal.status}`;
    const enforcement = this.storage.get('tskit_enforcements', appeal.enforcementId)!;
    const ref = parseRef(enforcement.ref)!;
    const accepted = event.appeal!.decision === 'accept';
    if (accepted && !enforcement.reversedAt) {
      if (enforcement.banked?.contentId != null) {
        const removeFromBank = (this.media as MediaHooks | undefined)?.removeFromBank;
        if (!removeFromBank) throw new Error(`enforcement ${enforcement.id} banked media but no media plugin is configured`);
        await removeFromBank(enforcement.banked.bank, enforcement.banked.contentId);
      }
      const undo = this.config.actions[enforcement.effect]?.undo;
      if (undo) await this.#runEffect(undo, { ref, event, enforcement, reversal: true });
    }
    const target = await this.#describe(ref, 'own');
    const decided = await this.#write(() => {
      const now = nowIso();
      if (accepted && !enforcement.reversedAt) {
        this.#reverse(enforcement);
        // An accepted appeal is a moderator decision: it also lifts what the upload gate did.
        for (const e of this.#active(enforcement.ref)) if (e.by === 'gate') this.#reverse(e);
      }
      this.storage.update('tskit_appeals', appeal.id, { status: accepted ? 'accepted' : 'rejected', decidedAt: now });
      this.notify(makeRef(this.userEntity, appeal.user), {
        kind: accepted ? 'appeal_accepted' : 'appeal_rejected',
        message: render(accepted ? this.messages.appealAccepted : this.messages.appealRejected, { target }),
        link: this.#links.appeal,
        ref: enforcement.ref,
      });
      return this.storage.get('tskit_appeals', appeal.id)!;
    });
    this.#emit('appeal.decided', { appeal: decided, enforcement: this.storage.get('tskit_enforcements', enforcement.id)!, event });
    return accepted ? `appeal accepted; reversed${enforcement.banked?.contentId != null && !enforcement.reversedAt ? `; removed from ${enforcement.banked.bank}` : ''}` : 'appeal rejected';
  }

  /**
   * Resolves the item's open reports (only those made in a millisecond before sequence number
   * `before`, when given). Only reports Coop has accepted are resolved: one still in the outbox
   * will join or open a Coop job of its own and get its own decision.
   */
  #resolveReports(refKey: string, resolution: 'actioned' | 'no_violation', message: string, before = Infinity): ReportRow[] {
    const open = this.storage.find('tskit_reports', { target: refKey, status: 'submitted' }).filter((r) => Date.parse(r.createdAt) < Math.floor(before / 1000));
    const now = nowIso();
    return open.map((r) => {
      this.storage.update('tskit_reports', r.id, { status: 'resolved', resolution, resolvedAt: now });
      this.notify(makeRef(this.userEntity, r.reporter), { kind: 'report_resolved', message, link: this.#links.reports, ref: refKey });
      return { ...r, status: 'resolved' as const, resolution, resolvedAt: now };
    });
  }

  get #links() {
    return { appeal: this.config.notifications?.links?.appeal ?? null, reports: this.config.notifications?.links?.reports ?? null };
  }

  #policyNames(policies: { id: string; name?: string }[]): string {
    const byId = new Map(Object.entries(this.state.policies).map(([key, id]) => [id, this.config.policies[key]?.name]));
    return listNames(
      policies.map((p) => p.name ?? byId.get(p.id) ?? ''),
      this.messages.noPolicy,
    );
  }

  /** "your post "Title"" (own) or "the post "Title"" (other), for messages. */
  async #describe(ref: EntityRef, perspective: 'own' | 'other', data?: EntityData | null): Promise<string> {
    const entity = this.config.entities[ref.entity]!;
    const d = data === undefined ? await this.load(ref).catch(() => null) : data;
    const noun = entity.noun ?? ref.entity;
    const displayField = entity.roles?.displayName;
    const name = d ? (this.#o.describe?.[ref.entity]?.(d) ?? (displayField ? String(d[displayField] ?? '') : '')) : '';
    if (entity.kind === 'user') return perspective === 'own' ? 'your account' : name ? `the user ${name}` : 'a user';
    const quoted = name && !this.#o.describe?.[ref.entity] ? `"${name}"` : name;
    if (perspective === 'own') return quoted ? `your ${noun} ${quoted}` : `your ${noun}`;
    return quoted ? `the ${noun} ${quoted}` : `a ${noun}`;
  }

  // ---------------------------------------------------------------- queries

  #enforcementView(e: EnforcementRow): EnforcementView {
    const action = this.config.actions[e.effect];
    const appeal = this.storage.find('tskit_appeals', { enforcementId: e.id }, { orderBy: 'createdAt', desc: true })[0];
    return {
      id: e.id,
      ref: e.ref,
      entity: parseRef(e.ref)!.entity,
      effect: e.effect,
      label: action?.label ?? action?.name ?? GATE_LABELS[e.effect] ?? e.effect,
      state: e.state,
      policies: e.policies.map((p) => p.name ?? p.id),
      reason: e.reason,
      by: e.by,
      createdAt: e.createdAt,
      reversedAt: e.reversedAt,
      appeal: appeal ? { id: appeal.id, status: appeal.status } : null,
      canAppeal: e.appealable && !e.reversedAt && !appeal,
    };
  }

  /** Decisions about a user (their content and their account), newest first. */
  enforcementsFor(user: EntityRef): EnforcementView[] {
    return this.storage
      .find('tskit_enforcements', { subject: user.id }, { orderBy: 'createdAt', desc: true })
      .filter((e) => e.effect !== 'dismiss')
      .map((e) => this.#enforcementView(e));
  }

  enforcement(id: string): EnforcementView | null {
    const e = this.storage.get('tskit_enforcements', id);
    return e ? this.#enforcementView(e) : null;
  }

  status(ref: EntityRef): StatusView {
    const active = this.#active(formatRef(ref)).filter((e) => e.effect !== 'dismiss');
    const withState = active.filter((e) => e.state).at(-1);
    const kind = this.config.entities[ref.entity]?.kind;
    return {
      ref: formatRef(ref),
      state: withState?.state ?? (kind === 'user' ? 'active' : 'published'),
      enforcements: active.map((e) => this.#enforcementView(e)),
    };
  }

  /** What the UI needs about the signed-in user. */
  me(user: EntityRef): AccountView {
    const status = this.status(user);
    const suspension = status.enforcements.filter((e) => e.state === 'suspended').at(-1);
    return {
      user: { id: user.id },
      active: status.state !== 'suspended',
      suspension: suspension ? { enforcementId: suspension.id, policies: suspension.policies } : null,
      unread: this.inbox(user).unreadCount(),
    };
  }

  isActive(user: EntityRef): boolean {
    return this.status(user).state !== 'suspended';
  }

  reportsBy(user: EntityRef): ReportView[] {
    return this.storage.find('tskit_reports', { reporter: user.id }, { orderBy: 'createdAt', desc: true }).map((r) => ({
      id: r.id,
      target: r.target,
      entity: parseRef(r.target)!.entity,
      policy: r.policy,
      policyLabel: this.config.policies[r.policy]?.userText ?? this.config.policies[r.policy]?.name ?? r.policy,
      details: r.details,
      status: r.status,
      resolution: r.resolution,
      statusLabel:
        r.status === 'resolved'
          ? r.resolution === 'actioned'
            ? 'Action taken'
            : 'No violation found'
          : r.status === 'failed'
            ? 'Could not be submitted'
            : 'Under review',
      createdAt: r.createdAt,
    }));
  }

  /**
   * Record a decision made outside Coop (e.g. the media gate). `subject` defaults to the item's
   * owner; `notice` (placeholder {target}) is sent to them as a notification of kind `effect`.
   */
  async recordEnforcement(input: {
    ref: EntityRef;
    effect: string;
    state?: string;
    by?: EnforcementRow['by'];
    policies?: EnforcementRow['policies'];
    reason?: string;
    subject?: string | null;
    notice?: string | false;
  }): Promise<EnforcementRow> {
    const data = input.subject === undefined || input.notice ? await this.load(input.ref).catch(() => null) : null;
    const subject = input.subject !== undefined ? input.subject : data ? await this.ownerOf(input.ref, data) : null;
    const message = input.notice && subject ? render(input.notice, { target: await this.#describe(input.ref, 'own', data) }) : null;
    const row: EnforcementRow = {
      id: newId('enf'),
      ref: formatRef(input.ref),
      effect: input.effect,
      coopActionId: null,
      policies: input.policies ?? [],
      by: input.by ?? 'gate',
      actor: null,
      reason: input.reason ?? null,
      subject,
      state: input.state ?? null,
      appealable: false,
      createdAt: nowIso(),
      reversedAt: null,
      seq: nextSeq(),
      reversedSeq: null,
    };
    await this.#write(() => {
      this.storage.insert('tskit_enforcements', row);
      if (message) this.notify(makeRef(this.userEntity, subject!), { kind: input.effect, message, ref: row.ref });
    });
    return row;
  }

  notify(user: EntityRef, n: { kind: string; message: string; link?: string | null; ref?: string | null }): NotificationRow {
    const row: NotificationRow = {
      id: newId('ntf'),
      seq: nextSeq(),
      user: user.id,
      kind: n.kind,
      message: n.message,
      link: n.link ?? null,
      ref: n.ref ?? null,
      createdAt: nowIso(),
      readAt: null,
    };
    this.storage.insert('tskit_notifications', row);
    this.#emit('notification.created', { notification: row });
    return row;
  }

  inbox(user: EntityRef) {
    const storage = this.storage;
    return {
      /** Newest first; `limit` is clamped to 1–100. */
      list: (limit = 100) => {
        const n = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 100));
        return storage.find('tskit_notifications', { user: user.id }, { orderBy: 'seq', desc: true, limit: n });
      },
      unreadCount: () => storage.find('tskit_notifications', { user: user.id, readAt: null }).length,
      markAllRead: () =>
        this.#write(() => {
          const now = nowIso();
          for (const n of storage.find('tskit_notifications', { user: user.id, readAt: null })) {
            storage.update('tskit_notifications', n.id, { readAt: now });
          }
        }),
    };
  }

  webhookEvents(limit = 50): WebhookEventRow[] {
    return this.storage.find('tskit_webhook_events', {}, { orderBy: 'receivedAt', desc: true, limit });
  }

  /**
   * Drops stored webhook deliveries (signed, replayable bodies) and delivered outbox rows older
   * than `retention`. The ledger, reports, appeals and notifications are kept.
   */
  async prune(now = Date.now()): Promise<{ webhookEvents: number; outbox: number }> {
    const keepEvents = this.#o.retention?.webhookEventsMs ?? 7 * DAY_MS;
    const keepOutbox = this.#o.retention?.deliveredOutboxMs ?? 7 * DAY_MS;
    return this.#write(() => ({
      webhookEvents: this.storage.deleteBefore('tskit_webhook_events', 'receivedAt', now - keepEvents),
      outbox: this.storage.deleteBefore('tskit_outbox', 'deliveredAt', new Date(now - keepOutbox).toISOString(), { status: 'done' }),
    }));
  }

  /** Whether `viewer` may see `target`'s moderation state: its owner, or whom `canView` allows. */
  async canView(viewer: EntityRef, target: EntityRef): Promise<'owner' | 'viewer' | false> {
    const data = await this.load(target);
    if (!data) return false;
    if ((await this.ownerOf(target, data)) === viewer.id) return 'owner';
    return (await this.#o.canView?.({ viewer, target, data })) ? 'viewer' : false;
  }

  // ---------------------------------------------------------------- events

  on<K extends keyof TrustSafetyEvents>(name: K, handler: (payload: TrustSafetyEvents[K]) => unknown): () => void {
    let set = this.#listeners.get(name);
    if (!set) this.#listeners.set(name, (set = new Set()));
    set.add(handler as (payload: never) => unknown);
    return () => set.delete(handler as (payload: never) => unknown);
  }

  #emit<K extends keyof TrustSafetyEvents>(name: K, payload: TrustSafetyEvents[K]): void {
    for (const handler of this.#listeners.get(name) ?? []) {
      try {
        const r = (handler as (p: TrustSafetyEvents[K]) => unknown)(payload);
        if (r instanceof Promise) r.catch((e) => this.#log.error(`[tskit] ${name} handler failed`, e));
      } catch (e) {
        this.#log.error(`[tskit] ${name} handler failed`, e);
      }
    }
  }

  close(): void {
    this.outbox.stop();
    clearInterval(this.#pruneTimer);
  }
}

export function createTrustSafety<M = undefined>(opts: TrustSafetyOptions<M>): TrustSafety<M> {
  return new TrustSafety(opts);
}
