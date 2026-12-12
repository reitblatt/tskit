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
import { TsError } from './errors.js';
import { handleHttp, type HttpRequest, type HttpResponse } from './http.js';
import { classifyCoopResponse, CoopClient, CoopError, CoopRetryableError } from './coop.js';
import { Delivery, type DeliveryConfig, type DeliveryTestHooks } from './delivery.js';
import { type EntityData, type MediaUrlFn, refValueId, toCoopItem } from './items.js';
import { DEFAULT_MESSAGES, listNames, render } from './messages.js';
import { inboxNotify, isInbox, type Notice, NOTIFY_INTERNAL, type NotifyContext, type NotifyHook, type NotifyInternal } from './notify.js';
import { createR3Guard, DUPLICATE, holdsInScope, type LedgerWriter, type R3Guard, reportsBefore } from './r3/guard.js';
import { eventIdFor, nextSeq } from './r3/seq.js';
import { versionHash } from './r3/versions.js';
import { type EntityRef, formatRef, fromCoopId, parseRef, ref as makeRef, toCoopId } from './refs.js';
import { loadState, stateFilePath, type TrustSafetyState } from './state.js';
import {
  type AppealRow,
  ConnectionTimeoutError,
  type EnforcementRow,
  type IsolationLevel,
  type ItemRow,
  newId,
  type NotificationRow,
  type ReportRow,
  type Storage,
  type StorageTx,
  type WebhookEventRow,
  withTimeout,
} from './storage.js';
import {
  bodyHash,
  classifyPayload,
  type ModerationEvent,
  normalizePayload,
  verifySignature,
  type WebhookResult,
} from './webhook.js';

export { TsError } from './errors.js';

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

/** App-owned state change. Must be idempotent: Coop may deliver a decision twice. Runs outside library transactions. */
export type EffectHandler = (ctx: EffectContext) => unknown;

type MaybePromise<T> = T | Promise<T>;
/**
 * `tx` is the transaction the library is running in (the app's, or its own): query through it when
 * set. `Tx` is the storage's transaction type (`Kysely<DB>` for `kyselyStorage(db)`).
 */
export interface HookOptions<Tx = unknown> {
  tx?: Tx;
}
/** Options of every method that reads or writes storage or calls an app hook. */
export interface TxOptions<Tx = unknown> {
  /** The app's transaction: the call runs inside it and commits with it. */
  tx?: Tx;
}
export type Loader<Tx = unknown> = (id: string, opts: HookOptions<Tx>) => MaybePromise<EntityData | null | undefined>;

/** Barriers for multi-instance tests. */
export interface TestHooks extends DeliveryTestHooks {
  /** `syncItem`: after the version is recorded, before `/items/async`. */
  beforeItemSend?: (ref: EntityRef) => unknown;
  afterBank?: (event: ModerationEvent) => unknown;
  afterEffects?: (event: ModerationEvent) => unknown;
  beforeLedgerTx?: (event: ModerationEvent) => unknown;
  /** The delivery clock (claims, backoff, `next_attempt_at`). */
  now?: () => number;
}

/** What `syncItem` did. Coop and network failures throw `CoopRetryableError`. */
export type SyncResult =
  | { status: 'sent' }
  /** The loader returned nothing; nothing was sent. */
  | { status: 'gone' }
  /** Coop will never accept this payload (400, 413, 422); `item.rejected` is emitted too. */
  | { status: 'rejected'; error: string };

/** `Tx`: the transaction type of `storage`, inferred from it; hooks and `{ tx }` options use it. */
export interface TrustSafetyOptions<M = undefined, Tx = unknown> {
  config: TrustSafetyConfig;
  /** Defaults to the state file next to the config (`.tskit/state.json`). */
  state?: TrustSafetyState;
  /** Where relative `stateFile` paths resolve. Default: cwd. */
  configDir?: string;
  storage: Storage<Tx>;
  effects?: Record<string, EffectHandler>;
  /** Entity data by id, keyed by the config's field names. Ref fields hold app ids. */
  load: Record<string, Loader<Tx>>;
  relations?: {
    /** Items in a thread, oldest first (comments on a post). Sent as report context. */
    thread?: (threadRef: EntityRef, entity: string, opts: HookOptions<Tx>) => MaybePromise<EntityRef[]>;
    /** A user's recent content. Sent as context when the user is reported. */
    byCreator?: (userRef: EntityRef, opts: HookOptions<Tx>) => MaybePromise<EntityRef[]>;
  };
  /** Display name of an entity in user-facing messages, e.g. `user: (u) => '@' + u.username`. */
  describe?: Record<string, (data: EntityData, opts: HookOptions<Tx>) => string | undefined>;
  /**
   * Whether a user may report an item: only what they can see. Required, so hidden items can't
   * be probed through the report API (a refused report answers like a missing item).
   */
  canReport: (input: { reporter: EntityRef; target: EntityRef; data: EntityData }, opts: HookOptions<Tx>) => MaybePromise<boolean>;
  /**
   * Whether a signed-in user other than the owner may learn an item's moderation state
   * (`GET /tskit/api/status/:ref`). Default: only the owner.
   */
  canView?: (input: { viewer: EntityRef; target: EntityRef; data: EntityData }, opts: HookOptions<Tx>) => MaybePromise<boolean>;
  /** URL Coop, HMA and moderators fetch a media field from. */
  mediaUrl?: MediaUrlFn;
  media?: (ts: AnyTrustSafety) => M;
  /** Override the REST client (tests). */
  coop?: Pick<CoopClient, 'submitItems' | 'submitReport' | 'submitAppeal'>;
  /** The poller that sends reports, appeals and `enqueueSync` items (design-storage.md §3.3). */
  delivery?: DeliveryConfig;
  /**
   * How notices reach users. Default `inboxNotify()`: the `tskit_notifications` inbox,
   * `/me/notifications` and `<ts-notifications>`. `false` sends none (and those routes answer 404).
   */
  notify?: NotifyHook<Tx> | false;
  webhooks?: {
    /** Postgres: dispatch transactions at once (each holds a pool connection). Default 4. */
    maxConcurrent?: number;
    /** How long a copy of a body waits for an earlier copy (and, on Postgres, for a slot). Default 20 000. */
    waitMs?: number;
    /** Postgres: deadline for banking and effects in the dispatch transaction. Default 60 000. */
    dispatchMs?: number;
  };
  /**
   * How long stored webhook deliveries (signed bodies, replayable) are kept. Pruned hourly while
   * the poller runs, or with `ts.prune()`. Default 7 days: longer than Coop's webhook retries
   * (24 h), so `Coop-Delivery-Id` dedupe still sees the first attempt.
   */
  retention?: { webhookEventsMs?: number };
  log?: Pick<Console, 'info' | 'warn' | 'error'>;
  testHooks?: TestHooks;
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
  by: EnforcementRow['decidedBy'];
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
  /**
   * `inboxNotify()` wrote a notice and tskit's transaction committed. Not emitted for a notice
   * written in the app's transaction (`{ tx }`): tskit can't see that commit.
   */
  'notification.created': { notification: NotificationRow };
  /**
   * The `notify` hook threw: its writes rolled back and the decision stands without the notice.
   * Emitted once the call that ran the hook returns: after tskit's commit, or, in a joined call,
   * before the app's.
   */
  'notify.failed': { notice: Notice; error: unknown };
  /**
   * The item can't be sent: Coop will never accept its current data (400, 413, 422), so it waits
   * for the next edit; or a queued ref's entity is no longer configured.
   */
  'item.rejected': { ref: EntityRef; error: Error };
  /** Coop rejected a report or appeal (400, 413, 422): it is `failed`, and the user may file it again. */
  'delivery.rejected': { kind: 'report' | 'appeal'; id: string; error: Error };
  /** Coop answered 401 or 403: check the API key. The send is retried. */
  'delivery.misconfigured': { kind: 'item' | 'report' | 'appeal'; status: number; error: Error };
}

export type { WebhookResult } from './webhook.js';

/** One webhook dispatch: the Postgres dispatch transaction (if any), its ledger writer and deadline, and work for after commit. */
interface Dispatch {
  t: StorageTx | undefined;
  write: LedgerWriter;
  signal: AbortSignal;
  after: (() => unknown)[];
  committed: Promise<void>;
}

const nowIso = () => new Date().toISOString();
const READ_COMMITTED: readonly IsolationLevel[] = ['read committed'];
const RC_OR_SERIALIZABLE: readonly IsolationLevel[] = ['read committed', 'serializable'];

/** Rejects with the signal's reason once it fires. */
function race<R>(p: Promise<R>, signal: AbortSignal): Promise<R> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<R>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- plugins and effects accept any media type
export type AnyTrustSafety = TrustSafety<any, any>;

/**
 * tskit for one app. `M` is the media plugin's type; `Tx` the storage's transaction type, which
 * types hooks and every `{ tx }` option. Annotating a variable, field or parameter as plain
 * `TrustSafety` (or `TrustSafety<M>`) sets `Tx` to `unknown`, so `{ tx }` then takes anything,
 * a wrong handle included, without a type error. Keep the type `createTrustSafety` infers
 * (`const ts = createTrustSafety(…)`, `typeof ts`), or spell it out: `TrustSafety<M, Kysely<DB>>`.
 */
export class TrustSafety<M = undefined, Tx = unknown> {
  readonly config: TrustSafetyConfig;
  readonly state: TrustSafetyState;
  readonly storage: Storage<Tx>;
  readonly media: M;
  readonly userEntity: string;
  readonly messages: Messages;
  // The private fields drop `Tx` (hooks take it as a parameter, which would make the class
  // contravariant in it): `TrustSafety<M, Kysely<DB>>` then still fits `TrustSafety<M>`.
  readonly #o: TrustSafetyOptions<M>;
  readonly #coop: NonNullable<TrustSafetyOptions['coop']>;
  readonly #publicKey: KeyObject;
  readonly #entityByTypeId: Map<string, string>;
  readonly #effectByActionId: Map<string, string>;
  readonly #listeners = new Map<string, Set<(payload: never) => unknown>>();
  readonly #log: Pick<Console, 'info' | 'warn' | 'error'>;
  readonly #delivery: Delivery;
  readonly #notifyHook: NotifyHook | false;

  /**
   * The JSON API the UI components call, framework-free: a framework adapter maps its request to
   * `{ method, path, query, body, user, contentType }` (path below the API mount, e.g. `/me`;
   * `contentType` the `Content-Type` header) and sends back `{ status, body }` as JSON. It answers
   * 415 to any request but GET and HEAD not typed `application/json` in a `utf-*` charset, body or
   * not, so a cross-site page can't call it without a CORS preflight. An adapter that parses bodies
   * first should skip that for requests it will refuse (see `refuseContentType`).
   */
  readonly http = { handle: (req: HttpRequest): Promise<HttpResponse> => handleHttp(this, req) };
  readonly #r3: R3Guard;
  readonly #test: TestHooks;
  #ready = false;
  #readying: Promise<void> | undefined;
  #pruneTimer: NodeJS.Timeout | undefined;

  constructor(opts: TrustSafetyOptions<M, Tx>) {
    validateConfig(opts.config);
    const legacy = opts as { busyTimeoutMs?: unknown; outbox?: unknown };
    if (legacy.busyTimeoutMs !== undefined) throw new ConfigError('busyTimeoutMs is gone: pass { tx } to ts calls inside your transactions instead');
    if (legacy.outbox !== undefined) throw new ConfigError('outbox is gone: items sync through ts.syncItem() or ts.enqueueSync(); poller options are under delivery');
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
    // Sound: the library calls the hooks only with this storage's handles.
    this.#o = opts as TrustSafetyOptions<M>;
    this.#test = opts.testHooks ?? {};
    this.config = opts.config;
    this.state = opts.state ?? loadState(stateFilePath(opts.config, opts.configDir));
    this.storage = opts.storage;
    this.userEntity = userEntityKey(opts.config);
    this.messages = { ...DEFAULT_MESSAGES, ...opts.config.notifications?.messages };
    this.#log = opts.log ?? console;
    this.#notifyHook = opts.notify === undefined ? inboxNotify() : (opts.notify as NotifyHook | false);
    if (this.#notifyHook !== false && typeof this.#notifyHook !== 'function') throw new ConfigError('notify must be a function, or false');
    this.#publicKey = createPublicKey(this.state.publicSigningKey);
    this.#entityByTypeId = new Map(Object.entries(this.state.itemTypes).map(([entity, typeId]) => [typeId, entity]));
    this.#effectByActionId = new Map(Object.entries(this.state.actions).map(([effect, id]) => [id, effect]));
    if (opts.coop) this.#coop = opts.coop;
    else {
      if (!opts.config.coop.apiKey) throw new Error('coop.apiKey is required (COOP_API_KEY)');
      this.#coop = new CoopClient({ url: opts.config.coop.url, apiKey: opts.config.coop.apiKey });
    }
    try {
      this.#delivery = new Delivery({
        ...opts.delivery,
        storage: this.storage,
        log: this.#log,
        now: this.#test.now,
        testHooks: this.#test,
        send: {
          items: (row) => this.#syncQueued(row),
          reports: (row) => this.#sendReport(row),
          appeals: (row) => this.#sendAppeal(row),
        },
      });
    } catch (e) {
      throw new ConfigError((e as Error).message);
    }
    this.#r3 = createR3Guard({
      storage: this.storage,
      config: this.config,
      webhooks: { maxConcurrent: 4, waitMs: 20_000, dispatchMs: 60_000, ...opts.webhooks },
      log: this.#log,
    });
    this.media = (opts.media?.(this) ?? undefined) as M;
  }

  /**
   * Checks once, at startup and outside any app transaction, that the database has the tskit
   * migrations; then starts the delivery poller and the prune timer (unless
   * `delivery.intervalMs` is false). Storage methods throw until it has succeeded. Only success is
   * remembered: call it again after migrating.
   */
  ready(): Promise<void> {
    if (this.#ready) return Promise.resolve();
    this.#readying ??= (async () => {
      try {
        const missing = await this.storage.missingMigrations();
        if (missing.length) throw new Error(`missing tskit migrations: ${missing.join(', ')}; run \`tskit migrate\` or apply \`tskit migrations sql\``);
        this.#ready = true;
        this.#delivery.start();
        if (this.#o.delivery?.intervalMs !== false) {
          this.#pruneTimer = setInterval(() => this.prune().catch((e) => this.#log.warn('[tskit] prune failed', e)), 3600_000);
          this.#pruneTimer.unref();
        }
      } finally {
        this.#readying = undefined;
      }
    })();
    return this.#readying;
  }

  #assertReady(): void {
    if (!this.#ready) throw new Error('call await ts.ready() first');
  }

  /** Runs `fn` in the app's transaction `tx`, or in a library transaction of its own. */
  async #tx<R>(method: string, tx: unknown, fn: (t: StorageTx) => Promise<R>, isolation?: readonly IsolationLevel[]): Promise<R> {
    this.#assertReady();
    try {
      return await this.storage.transaction(fn, { join: tx as Tx | undefined, isolation });
    } catch (e) {
      if (e instanceof ConnectionTimeoutError && tx === undefined) {
        throw new ConnectionTimeoutError(`a transaction holds the only database connection: pass { tx } to ts.${method}()`);
      }
      throw e;
    }
  }

  /** An app hook. Inside a transaction on a single connection, it must finish within `waitMs`. */
  #hook<R>(name: string, tx: unknown, call: (opts: HookOptions<Tx>) => MaybePromise<R>): Promise<R> {
    if (tx === undefined || this.storage.multipleConnections) return Promise.resolve().then(() => call({ tx: tx as Tx | undefined }));
    // The hook's handle stops working when its call returns or times out (a hook that outlived its
    // bound must not write into the transaction the library carries on with).
    const scoped = this.storage.scopeHandle?.(tx) ?? { handle: tx, end: () => {} };
    const p = Promise.resolve().then(() => call({ tx: scoped.handle as Tx }));
    const s = this.storage.waitMs / 1000;
    return withTimeout(p, this.storage.waitMs, () => new Error(`hook ${name} did not finish in ${s} s (does it query db instead of tx?)`)).finally(() => scoped.end());
  }

  /** The app's transaction handle for `ts.<method>(…, { tx })`: binds `tx` to every method. */
  in(tx: Tx) {
    const o = { tx };
    return {
      enqueueSync: (ref: EntityRef) => this.enqueueSync(ref, o),
      report: (input: Parameters<TrustSafety['report']>[0]) => this.report(input, o),
      appeal: (input: Parameters<TrustSafety['appeal']>[0]) => this.appeal(input, o),
      recordEnforcement: (input: Parameters<TrustSafety['recordEnforcement']>[0]) => this.recordEnforcement(input, o),
      notify: (user: EntityRef, n: Parameters<TrustSafety['notify']>[1]) => this.notify(user, n, o),
      status: (ref: EntityRef) => this.status(ref, o),
      me: (user: EntityRef) => this.me(user, o),
      isActive: (user: EntityRef) => this.isActive(user, o),
      enforcementsFor: (user: EntityRef) => this.enforcementsFor(user, o),
      enforcement: (id: string) => this.enforcement(id, o),
      reportsBy: (user: EntityRef) => this.reportsBy(user, o),
      inbox: (user: EntityRef) => this.inbox(user, o),
      webhookEvents: (limit?: number) => this.webhookEvents(limit, o),
      canView: (viewer: EntityRef, target: EntityRef) => this.canView(viewer, target, o),
      load: (ref: EntityRef) => this.load(ref, o),
      ownerOf: (ref: EntityRef, data?: EntityData | null) => this.ownerOf(ref, data, o),
    };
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

  /** The app's data for `ref`, through its `load` hook. */
  load(ref: EntityRef, opts: TxOptions<Tx> = {}): Promise<EntityData | null> {
    return this.#load(ref, opts.tx);
  }

  async #load(ref: EntityRef, tx: unknown): Promise<EntityData | null> {
    const loader = this.#o.load[ref.entity];
    if (!loader) throw new Error(`no load.${ref.entity}() configured`);
    return (await this.#hook(`load.${ref.entity}`, tx, (o) => loader(ref.id, o))) ?? null;
  }

  async toCoopItem(ref: EntityRef, data?: EntityData | null, opts: TxOptions<Tx> = {}) {
    const d = data ?? (await this.#load(ref, opts.tx));
    return d ? toCoopItem(this.config, this.state, ref, d, this.#o.mediaUrl) : null;
  }

  /** App id of the user an item belongs to (the user themself for user entities). */
  ownerOf(ref: EntityRef, data?: EntityData | null, opts: TxOptions<Tx> = {}): Promise<string | null> {
    return this.#ownerOf(ref, data, opts.tx);
  }

  async #ownerOf(ref: EntityRef, data: EntityData | null | undefined, tx: unknown): Promise<string | null> {
    const entity = this.config.entities[ref.entity]!;
    if (entity.kind === 'user') return ref.id;
    const field = entity.roles?.creatorId;
    const d = data === undefined ? await this.#load(ref, tx) : data;
    return field && d ? refValueId(d[field]) : null;
  }

  // ---------------------------------------------------------------- outbound

  #entity(ref: EntityRef): void {
    if (!this.config.entities[ref.entity]) throw new TsError('invalid', `unknown entity '${ref.entity}'`);
    if (!this.#o.load[ref.entity]) throw new Error(`no load.${ref.entity}() configured`);
  }

  /**
   * Loads `ref` now and sends it to Coop's `/items/async` (create, edit, delete). Idempotent: call
   * it from whatever runs the app's other after-commit work (a job queue, an outbox), after the
   * write has committed. Takes no transaction: it would hold it across the request.
   */
  async syncItem(ref: EntityRef, opts?: { tx?: never }): Promise<SyncResult> {
    if (opts?.tx !== undefined) throw new TypeError('syncItem takes no tx: call it after your transaction commits, or use enqueueSync(ref, { tx })');
    this.#assertReady();
    this.#entity(ref);
    const key = formatRef(ref);
    const gen = (await this.storage.get('items', key))?.queuedGen ?? 0;
    try {
      const data = await this.#load(ref, undefined);
      if (!data) {
        await this.storage.recordItem(key, { doneGen: gen, lastError: null, rejectedAt: null });
        this.#log.info(`[tskit sync] ${key} did not load: nothing sent`);
        return { status: 'gone' };
      }
      const item = toCoopItem(this.config, this.state, ref, data, this.#o.mediaUrl);
      // Recorded before the send: Coop's rules can call back before /items/async answers (R3).
      await this.storage.recordItem(key, { version: { hash: versionHash(this.config.entities[ref.entity]!, item.data), seq: nextSeq() } });
      await this.#test.beforeItemSend?.(ref);
      const outcome = await this.#coopSend('item', () => this.#coop.submitItems([item]));
      if (outcome.rejected) {
        const error = outcome.rejected;
        await this.storage.recordItem(key, { doneGen: gen, lastError: error.message.slice(0, 2000), rejectedAt: nowIso() });
        this.#log.warn(`[tskit sync] ${key} rejected by Coop: ${error.message}`);
        this.#emit('item.rejected', { ref, error });
        return { status: 'rejected', error: error.message };
      }
      await this.storage.recordItem(key, { doneGen: gen, lastError: null, rejectedAt: null });
      return { status: 'sent' };
    } catch (e) {
      await this.storage
        .recordItem(key, { lastError: String((e as Error)?.message ?? e).slice(0, 2000) })
        .catch((e2) => this.#log.warn(`[tskit sync] could not record the failure for ${key}`, e2));
      throw e;
    }
  }

  /**
   * The poller's send of an `enqueueSync` row. A ref whose entity is no longer configured can never
   * be sent: it is finished as rejected (`item.rejected`, and `tskit doctor` lists it).
   */
  async #syncQueued(row: ItemRow): Promise<SyncResult> {
    const ref = parseRef(row.ref);
    if (ref && this.config.entities[ref.entity]) return this.syncItem(ref);
    const error = new Error(`'${row.ref}' is not an item of a configured entity`);
    await this.storage.recordItem(row.ref, { doneGen: row.queuedGen, lastError: error.message, rejectedAt: nowIso() });
    this.#log.warn(`[tskit sync] ${error.message}: not sent`);
    this.#emit('item.rejected', { ref: ref ?? makeRef('?', row.ref), error });
    return { status: 'rejected', error: error.message };
  }

  /**
   * Sends to Coop and classifies the answer (`classifyCoopResponse`): resolves with the response,
   * or with `rejected` when Coop will never accept it; throws `CoopRetryableError` otherwise.
   */
  async #coopSend(kind: 'item' | 'report' | 'appeal', send: () => Promise<unknown>): Promise<{ response?: unknown; rejected?: Error }> {
    try {
      return { response: await send() };
    } catch (e) {
      const status = e instanceof CoopError ? e.status || undefined : undefined;
      const outcome = e instanceof CoopError ? classifyCoopResponse(status, e.body) : 'retryable';
      if (outcome === 'rejected') return { rejected: e as Error };
      if (outcome === 'misconfigured') this.#emit('delivery.misconfigured', { kind, status: status!, error: e as Error });
      throw new CoopRetryableError(String((e as Error)?.message ?? e), { status, misconfigured: outcome === 'misconfigured', cause: e });
    }
  }

  /**
   * Built-in fallback for apps with no job queue: marks `ref` for the poller, which calls
   * `syncItem`. Pass the app's transaction as `tx` and the mark commits or rolls back with the
   * app's write. Enqueue last in the transaction, in a stable order (design-storage.md §6).
   */
  async enqueueSync(ref: EntityRef, opts: TxOptions<Tx> = {}): Promise<void> {
    this.#entity(ref);
    const now = (this.#test.now ?? Date.now)();
    if (opts.tx === undefined) {
      this.#assertReady();
      try {
        await this.storage.enqueueItem(formatRef(ref), now);
      } catch (e) {
        if (e instanceof ConnectionTimeoutError) throw new ConnectionTimeoutError('a transaction holds the only database connection: pass { tx } to ts.enqueueSync()');
        throw e;
      }
      return;
    }
    await this.#tx('enqueueSync', opts.tx, (t) => t.enqueueItem(formatRef(ref), now));
  }

  /** The fallback's view of `ref`: `pending` reflects only `enqueueSync`; an app's own queue is invisible to tskit. */
  async syncStatus(ref: EntityRef): Promise<{ pending: boolean; lastError: string | null; rejectedAt: string | null } | undefined> {
    this.#assertReady();
    const row = await this.storage.get('items', formatRef(ref));
    return row && { pending: row.queuedGen > row.doneGen, lastError: row.lastError, rejectedAt: row.rejectedAt };
  }

  policyList(): { key: string; label: string; name: string }[] {
    return Object.entries(this.config.policies).map(([key, p]) => ({ key, name: p.name, label: p.userText ?? p.name }));
  }

  async report(
    input: { reporter: EntityRef; target: EntityRef; policy: string; details?: string; context?: 'auto' | 'none' },
    opts: TxOptions<Tx> = {},
  ): Promise<ReportRow> {
    const { reporter, target } = input;
    if (reporter.entity !== this.userEntity) throw new TsError('invalid', 'reporter must be a user');
    if (!this.config.entities[target.entity]) throw new TsError('invalid', `unknown entity '${target.entity}'`);
    const policy = this.config.policies[input.policy];
    const policyId = this.state.policies[input.policy];
    if (!policy || !policyId) throw new TsError('invalid', 'Pick a reason');
    return this.#tx(
      'report',
      opts.tx,
      async (t) => {
        const h = t.handle;
        if ((await this.#status(t, reporter)).state === 'suspended') throw new TsError('suspended', 'Your account is suspended.');
        const data = await this.#load(target, h);
        if (!data || !(await this.#hook('canReport', h, (o) => this.#o.canReport({ reporter, target, data }, o)))) {
          throw new TsError('not_found', 'Nothing to report.');
        }
        if ((await this.#ownerOf(target, data, h)) === reporter.id) throw new TsError('self_report', 'You cannot report yourself.');
        const details = (input.details ?? '').trim().slice(0, 1000);
        const createdAt = nowIso();
        const report: ReportRow = {
          id: newId('rep'),
          reporter: reporter.id,
          target: formatRef(target),
          policy: input.policy,
          details,
          status: 'pending',
          coopReportId: null,
          resolution: null,
          createdAt,
          resolvedAt: null,
          // Snapshot now: the moderator should see what the reporter saw.
          payload: {
            reporter: { kind: 'user', ...this.coopItemId(reporter) },
            reportedAt: createdAt,
            reportedForReason: { policyId, reason: details || undefined },
            reportedItem: toCoopItem(this.config, this.state, target, data, this.#o.mediaUrl),
            ...(input.context === 'none' ? {} : await this.#reportContext(target, data, h)),
          },
          ...this.#due(),
        };
        // The unique index on open reports is the guarantee, under any interleaving.
        if (!(await t.insert('reports', report, { onConflict: 'nothing' }))) throw new TsError('duplicate', 'You already reported this; it is under review.');
        return report;
      },
      RC_OR_SERIALIZABLE,
    );
  }

  /** Delivery columns of a row due now. */
  #due() {
    return { nextAttemptAt: (this.#test.now ?? Date.now)(), claimedUntil: null, attempts: 0, lastError: null };
  }

  async #reportContext(target: EntityRef, data: EntityData, tx: unknown) {
    const entity = this.config.entities[target.entity]!;
    const fields = Object.fromEntries(Object.entries(entity.fields).map(([k, v]) => [k, String(typeof v === 'string' ? v : v.type)]));
    const refOf = (field: string | undefined): EntityRef | null => {
      if (!field || data[field] == null) return null;
      const to = fields[field]!.replace(/!$/, '').replace(/^ref:/, '');
      return makeRef(to, refValueId(data[field])!);
    };
    const items = async (refs: EntityRef[]) => {
      const out = [];
      for (const r of refs) {
        const item = await this.toCoopItem(r, undefined, { tx: tx as Tx });
        if (item) out.push(item);
      }
      return out;
    };
    const isContent = (r: EntityRef) => this.config.entities[r.entity]?.kind === 'content';
    const { thread, byCreator } = this.#o.relations ?? {};

    if (entity.kind === 'user') {
      // Coop drops non-CONTENT additionalItems from review jobs (R8), so only content goes here.
      const recent = (byCreator ? await this.#hook('relations.byCreator', tx, (o) => byCreator(target, o)) : []).filter(isContent);
      return recent.length ? { additionalItems: await items(recent) } : {};
    }
    const context: Record<string, unknown> = {};
    const additional: EntityRef[] = [];
    const threadRef = refOf(entity.roles?.threadId);
    if (threadRef) {
      const inThread = thread ? await this.#hook('relations.thread', tx, (o) => thread(threadRef, target.entity, o)) : [];
      if (inThread.length) {
        context.reportedItemThread = await items(inThread);
        context.reportedItemsInThread = [this.coopItemId(target)];
      }
      if (isContent(threadRef)) additional.push(threadRef);
    }
    const parentRef = refOf(entity.roles?.parentId);
    if (parentRef && isContent(parentRef)) additional.push(parentRef);
    if (additional.length) context.additionalItems = await items(additional);
    return context;
  }

  async appeal(input: { user: EntityRef; enforcementId: string; reason: string }, opts: TxOptions<Tx> = {}): Promise<AppealRow> {
    return this.#tx(
      'appeal',
      opts.tx,
      async (t) => {
        const enforcement = await t.get('enforcements', input.enforcementId);
        if (!enforcement || enforcement.subject !== input.user.id) throw new TsError('not_found', 'Nothing to appeal.');
        if (!enforcement.appealable || enforcement.reversedAt) throw new TsError('not_appealable', 'This decision cannot be appealed.');
        const reason = (input.reason ?? '').trim().slice(0, 2000);
        if (!reason) throw new TsError('invalid', 'Please explain your appeal');
        const id = newId('apl');
        const createdAt = nowIso();
        const ref = parseRef(enforcement.ref)!;
        const appeal: AppealRow = {
          id,
          enforcementId: enforcement.id,
          userId: input.user.id,
          reason,
          status: 'pending',
          createdAt,
          decidedAt: null,
          payload: {
            appealId: id,
            appealedBy: this.coopItemId(input.user),
            appealedAt: createdAt,
            actionedItem: (await this.toCoopItem(ref, undefined, { tx: t.handle as Tx })) ?? this.coopItemId(ref),
            actionsTaken: [enforcement.coopActionId],
            appealReason: reason,
            violatingPolicies: enforcement.policies.map((p) => ({ id: p.id })),
          },
          coopAppealId: null,
          ...this.#due(),
        };
        if (!(await t.insert('appeals', appeal, { onConflict: 'nothing' }))) throw new TsError('duplicate', 'You already appealed this decision.');
        return appeal;
      },
      RC_OR_SERIALIZABLE,
    );
  }

  /** Poller: sends a pending report and records the outcome; throws to retry. */
  async #sendReport(row: ReportRow): Promise<void> {
    const { response, rejected } = await this.#coopSend('report', () => this.#coop.submitReport(row.payload));
    if (rejected) {
      await this.storage.update('reports', { id: row.id, status: 'pending' }, { status: 'failed', lastError: rejected.message.slice(0, 2000) });
      this.#log.warn(`[tskit delivery] report ${row.id} rejected by Coop: ${rejected.message}`);
      this.#emit('delivery.rejected', { kind: 'report', id: row.id, error: rejected });
      return;
    }
    const coopReportId = (response as { reportId?: unknown } | undefined)?.reportId;
    await this.storage.update('reports', { id: row.id, status: 'pending' }, { status: 'submitted', coopReportId: coopReportId == null ? null : String(coopReportId), lastError: null });
  }

  async #sendAppeal(row: AppealRow): Promise<void> {
    const { response, rejected } = await this.#coopSend('appeal', () => this.#coop.submitAppeal(row.payload));
    if (rejected) {
      await this.storage.update('appeals', { id: row.id, status: 'pending' }, { status: 'failed', lastError: rejected.message.slice(0, 2000) });
      this.#log.warn(`[tskit delivery] appeal ${row.id} rejected by Coop: ${rejected.message}`);
      this.#emit('delivery.rejected', { kind: 'appeal', id: row.id, error: rejected });
      return;
    }
    const coopAppealId = (response as { appealId?: unknown } | undefined)?.appealId;
    await this.storage.update('appeals', { id: row.id, status: 'pending' }, { status: 'submitted', coopAppealId: coopAppealId == null ? null : String(coopAppealId), lastError: null });
  }

  /**
   * Sends due reports, appeals and `enqueueSync` items until none is due, `limit` sends were
   * started, or `maxMs` has passed; then stops claiming and awaits in-flight sends (each at most
   * the 20 s client timeout). For cron when `delivery.intervalMs` is false: set `maxMs` to the
   * function's timeout minus 25 s. Returns the sends started per kind.
   */
  deliver(opts: { limit?: number; maxMs?: number } = {}): Promise<{ items: number; reports: number; appeals: number }> {
    this.#assertReady();
    return this.#delivery.deliver(opts);
  }

  // ---------------------------------------------------------------- inbound

  /**
   * Verify → serialize copies of the body → dedupe → normalize → guards → effects → ledger.
   * `deliveryId` is Coop's `Coop-Delivery-Id` header (same on every retry of a delivery), when sent.
   */
  async handleWebhook(input: { rawBody: Uint8Array; signature?: string | null; deliveryId?: string | null }): Promise<WebhookResult> {
    this.#assertReady();
    const raw = input.rawBody ?? new Uint8Array();
    if (!verifySignature(this.#publicKey, raw, input.signature)) {
      this.#emit('webhook.rejected', { reason: input.signature ? 'invalid signature' : 'missing signature', signature: input.signature ?? undefined });
      this.#log.warn(`[tskit webhook] rejected: ${input.signature ? 'invalid' : 'missing'} signature`);
      return { status: 401, body: { error: 'invalid signature' } };
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch {
      return { status: 400, body: { error: 'invalid JSON' } };
    }
    const hash = bodyHash(raw);
    const deliveryId = typeof input.deliveryId === 'string' && input.deliveryId.trim() ? input.deliveryId.trim().slice(0, 200) : null;
    const after: (() => unknown)[] = [];
    let settle!: () => void;
    const committed = new Promise<void>((r) => (settle = r));
    let result: WebhookResult;
    try {
      // One copy of a body at a time: a later copy is processed after the first, against its outcome.
      result = await this.#r3.serialize(hash, (t, write, signal) =>
        this.#processWebhook(raw, body, hash, input.signature!, deliveryId, { t, write, signal, after, committed }),
      );
    } finally {
      settle();
    }
    if (result.status === 200) {
      for (const f of after) {
        try {
          await f();
        } catch (e) {
          this.#log.error('[tskit webhook] after-commit step failed', e);
        }
      }
    }
    return result;
  }

  async #processWebhook(raw: Uint8Array, body: unknown, hash: string, signature: string, deliveryId: string | null, ctx: Dispatch): Promise<WebhookResult> {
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
      const seen = await this.#on(ctx, async (t) => {
        const sameId = deliveryId ? (await t.find('webhook_events', { deliveryId })).filter((e) => e.outcome !== null && e.error === null) : [];
        const done = sameId.find((e) => e.hash === hash);
        if (!done) await t.insert('webhook_events', row);
        return { done, reused: sameId.length > 0 };
      });
      if (seen.done) return { status: 200, body: { ok: true, duplicate: true, eventId: seen.done.eventId } };
      stored = true;
      if (seen.reused) this.#log.warn(`[tskit webhook] delivery id ${deliveryId} was already used for a different body; processing this one on its own`);
      // 200 for no-ops and items that aren't ours: Coop never retries 4xx, and a deleted item is final.
      const outcome = event ? await this.#dispatch(event, row, ctx) : 'ignored: not an item of this app';
      await this.#on(ctx, (t) => t.update('webhook_events', { id: row.id }, { processedAt: Date.now(), outcome }));
      this.#log.info(`[tskit webhook] ${row.kind} ${row.ref ?? ''}: ${outcome}`);
      return { status: 200, body: { ok: true, outcome, eventId, ...(outcome.startsWith(DUPLICATE) ? { duplicate: true } : {}) } };
    } catch (e) {
      // The error goes on the row, which keeps `banked` for the retry. In a Postgres dispatch
      // transaction that can't take the write, the whole delivery rolls back.
      if (stored) {
        await this.#on(ctx, (t) => t.update('webhook_events', { id: row.id }, { error: String((e as Error)?.stack ?? e) })).catch((e2) => {
          if (ctx.t) throw e2;
        });
      }
      this.#log.error(`[tskit webhook] ${row.kind} ${row.ref ?? ''} failed`, e);
      // 5xx so Coop retries.
      return { status: 500, body: { error: 'processing failed' } };
    }
  }

  /** A statement group in the dispatch transaction (Postgres) or in a library transaction of its own. */
  #on<R>(ctx: Dispatch, fn: (t: StorageTx) => Promise<R>): Promise<R> {
    return ctx.t ? fn(ctx.t) : this.storage.transaction(fn);
  }

  #dispatch(event: ModerationEvent, row: WebhookEventRow, ctx: Dispatch): Promise<string> {
    if (event.kind === 'action') return this.#applyAction(event, row, ctx);
    if (event.kind === 'dismiss') return this.#applyDismiss(event, row, ctx);
    return this.#applyAppeal(event, ctx);
  }

  async #runEffect(effect: string, ctx: Omit<EffectContext, 'effect' | 'ts'>, signal: AbortSignal): Promise<void> {
    const handler = this.#o.effects?.[effect];
    if (!handler) return;
    await race(
      Promise.resolve().then(() => handler({ ...ctx, effect, ts: this })),
      signal,
    );
  }

  /**
   * Strike thresholds and author actions name the content item; act on its creator when the action
   * is for users. Null when it's for users but no user can be found.
   */
  async #targetFor(action: ActionConfig, event: ModerationEvent, tx: unknown): Promise<EntityRef | null> {
    const forCreator = action.target === 'creator' || !action.on.includes(event.ref.entity);
    if (forCreator && action.on.includes(this.userEntity) && this.config.entities[event.ref.entity]?.kind === 'content') {
      if (event.creator?.entity === this.userEntity) return event.creator;
      // Coop's creator lookup is best-effort; the item's creatorId role knows too.
      const owner = await this.#ownerOf(event.ref, undefined, tx).catch(() => null);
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

  #active(t: StorageTx | undefined, refKey: string): Promise<EnforcementRow[]> {
    return (t ?? this.storage).find('enforcements', { ref: refKey, reversedAt: null }, { orderBy: 'seq' });
  }

  /** A signed body that is not acted on, so operators can see it (it is still answered 200). */
  #refuse(event: ModerationEvent, row: WebhookEventRow, reason: string, ctx: Dispatch): string {
    this.#log.warn(`[tskit webhook] refused ${row.kind} ${row.ref ?? ''}: ${reason}`);
    ctx.after.push(() => this.#emit('webhook.refused', { event, reason, eventId: row.eventId, deliveryId: row.deliveryId ?? null }));
    return `ignored: ${reason}`;
  }

  async #reverse(t: StorageTx, e: EnforcementRow): Promise<boolean> {
    return (await t.update('enforcements', { id: e.id, reversedAt: null }, { reversedAt: nowIso(), reversedSeq: nextSeq() })).length > 0;
  }

  #isProvisional(e: EnforcementRow): boolean {
    return e.decidedBy === 'gate' || Boolean(this.config.actions[e.effect]?.review);
  }

  async #applyAction(event: ModerationEvent, row: WebhookEventRow, ctx: Dispatch): Promise<string> {
    const h = ctx.t?.handle;
    const effect = event.effect;
    const action = effect ? this.config.actions[effect] : undefined;
    if (!effect || !action) return `ignored: unknown effect ${effect ?? '(none)'}`;
    const target = await this.#targetFor(action, event, h);
    if (!target) return `ignored: ${effect} is for users, and neither Coop nor the item names one`;
    const refKey = formatRef(target);
    // Every ledger row for the target and the item's latest version sent: read now, and again under the lock.
    const read = async (t: StorageTx | undefined) =>
      [await (t ?? this.storage).find('enforcements', { ref: refKey }, { orderBy: 'seq' }), await this.#r3.sentSeq(formatRef(event.ref), t)] as const;
    const verdict = this.#r3.checkAction(event, row, ...(await read(ctx.t)));
    if (verdict) return verdict.refused ? this.#refuse(event, row, verdict.refused, ctx) : verdict.outcome;

    const data = await this.#load(target, h);
    if (!data) return 'ignored: unknown item';
    if (this.#ignoreAsDeleted(target, data)) return 'ignored: deleted by its owner';
    const active = await this.#active(ctx.t, refKey);
    const existing = action.state || action.undo ? active.find((e) => e.effect === effect) : undefined;
    // The gate already told the owner; Coop's rules matching the same bank shouldn't tell them again.
    const gated = event.by !== 'moderator' && active.some((e) => e.decidedBy === 'gate');
    const subject =
      this.config.entities[target.entity]!.kind === 'user'
        ? target.id
        : ((event.creator?.entity === this.userEntity ? event.creator.id : null) ?? (await this.#ownerOf(target, data, h)));

    let banked: EnforcementRow['banked'] = existing?.banked ?? null;
    if (action.bank && !banked) {
      banked = await this.#r3.bankedByFailedAttempt(row, refKey);
      if (!banked) {
        const addToBank = (this.media as MediaHooks | undefined)?.addToBank;
        if (!addToBank) throw new Error(`action '${effect}' banks media but no media plugin is configured`);
        const bank = action.bank;
        const adding = addToBank(bank, target).then((res) => ({ bank, contentId: (res as { id?: number | string } | undefined)?.id ?? null }));
        // Banking that finishes after the deadline is still written onto the committed row, for the retry to reuse.
        adding
          .then(async (late) => {
            if (!ctx.signal.aborted) return;
            await ctx.committed;
            await this.storage.update('webhook_events', { id: row.id }, { banked: late });
          })
          .catch((e) => this.#log.warn(`[tskit webhook] could not record late banking for ${row.id}`, e));
        banked = await race(adding, ctx.signal);
        await this.#test.afterBank?.(event);
        const b = banked;
        await this.#on(ctx, (t) => t.update('webhook_events', { id: row.id }, { banked: b }));
      }
    }
    const ownBank = banked && banked !== existing?.banked ? banked : null;
    await this.#runEffect(effect, { ref: target, event, reversal: false }, ctx.signal);
    if (action.then) await this.#runEffect(action.then, { ref: target, event, reversal: false }, ctx.signal);
    await this.#test.afterEffects?.(event);

    const enforcement: EnforcementRow = {
      id: newId('enf'),
      ref: refKey,
      effect,
      coopActionId: event.coopActionId ?? null,
      policies: event.policies,
      decidedBy: event.by,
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
      !gated && subject && action.message !== false
        ? render(action.message ?? this.messages.decision, {
            actor: event.by === 'moderator' ? this.messages.actorModerator : this.messages.actorAutomated,
            target: await this.#describe(target, 'own', data, h),
            policies,
          }) + (enforcement.appealable ? ` ${this.messages.appealHint}` : '')
        : null;
    const reported = await this.#describe(target, 'other', data, h);

    await this.#test.beforeLedgerTx?.(event);
    const done = await ctx.write(async (t) => {
      await t.lock('ref', refKey);
      // Another body for the item may have been written since the pre-check.
      const recheck = this.#r3.checkAction(event, row, ...(await read(t)));
      if (recheck) return { recheck };
      const current = await this.#active(t, refKey);
      const now = action.state || action.undo ? current.find((e) => e.effect === effect) : undefined;
      for (const e of current) {
        if (e.id === now?.id) continue;
        // Holds (the upload gate, review actions) are provisional: a moderator's decision replaces them.
        const superseded = event.by === 'moderator' && !action.review && this.#isProvisional(e);
        if (superseded || this.config.actions[e.effect]?.undo === effect) await this.#reverse(t, e);
      }
      if (now) await t.update('enforcements', { id: now.id }, { eventHashes: [...(now.eventHashes ?? []), row.hash] });
      else await t.insert('enforcements', enforcement);
      if (notice && !now) {
        await this.#notify(t, { user: makeRef(this.userEntity, subject!), kind: effect, message: notice, link: enforcement.appealable ? this.#links.appeal : null, ref: refKey, cause: 'decision' }, ctx.after);
      }
      // A review hold sends the item to moderators; their decision resolves the reports.
      const resolved = action.review ? [] : await this.#resolveReports(t, refKey, 'actioned', render(this.messages.reportActioned, { reported, policies }), Infinity, ctx.after);
      return { existing: now, resolved };
    });
    if (ownBank && (done.recheck || done.existing)) this.#unbankLoser(refKey, ownBank, ctx);
    if (done.recheck) return done.recheck.refused ? this.#refuse(event, row, done.recheck.refused, ctx) : done.recheck.outcome;
    const applied = done.existing ?? enforcement;
    ctx.after.push(() => this.#emit('decision.applied', { event, ref: target, enforcement: applied, isNew: !done.existing }));
    for (const report of done.resolved ?? []) ctx.after.push(() => this.#emit('report.resolved', { report, event }));
    if (done.existing) return `already applied ${effect}`;
    return `applied ${effect}${banked ? `; banked in ${banked.bank}` : ''}${gated && subject && action.message !== false ? '; owner already notified by the gate' : ''}`;
  }

  /** Content this body banked but the ledger refused or merged: out of the bank after commit, unless an enforcement uses it. */
  #unbankLoser(refKey: string, banked: NonNullable<EnforcementRow['banked']>, ctx: Dispatch): void {
    const removeFromBank = (this.media as MediaHooks | undefined)?.removeFromBank;
    if (banked.contentId == null || !removeFromBank) return;
    ctx.after.push(async () => {
      const rows = await this.storage.find('enforcements', { ref: refKey });
      if (!rows.some((e) => e.banked?.bank === banked.bank && e.banked.contentId === banked.contentId)) await removeFromBank(banked.bank, banked.contentId!);
    });
  }

  async #applyDismiss(event: ModerationEvent, row: WebhookEventRow, ctx: Dispatch): Promise<string> {
    const h = ctx.t?.handle;
    const refKey = formatRef(event.ref);
    const data = await this.#load(event.ref, h);
    // Coop's Ignore body carries the item data the job was about. If the item changed since, the
    // moderator ignored an older version (or the body is replayed): leave what is about newer
    // versions (holds and reports after the next version was submitted, rules on them) alone.
    const stale = await this.#r3.ignoreScope(event, refKey, ctx.t);
    const newer = stale?.next ?? null;
    // A dismiss lifts review holds (photos: "Ignore" on a held photo publishes it). A gate block
    // is a known-bad match, not a hold: dismissing a job about the item doesn't publish it.
    const holds = holdsInScope(
      (await this.#active(ctx.t, refKey)).filter((e) => this.config.actions[e.effect]?.review || (e.decidedBy === 'gate' && e.effect === 'gate:hold')),
      stale,
    );
    for (const hold of holds) {
      const undo = hold.decidedBy === 'gate' ? this.config.media?.gate?.release : this.config.actions[hold.effect]?.undo;
      if (undo && data) await this.#runEffect(undo, { ref: event.ref, event, enforcement: hold, reversal: true }, ctx.signal);
    }
    await this.#test.afterEffects?.(event);
    const reported = await this.#describe(event.ref, 'other', data, h);
    const owner = holds.find((x) => x.subject)?.subject ?? null;
    const released = owner && data ? render(this.messages.released, { target: await this.#describe(event.ref, 'own', data, h) }) : null;
    await this.#test.beforeLedgerTx?.(event);
    const { resolved, lifted } = await ctx.write(async (t) => {
      await t.lock('ref', refKey);
      // Only holds still active: another decision may have lifted them since.
      let lifted = 0;
      for (const hold of holds) if (await this.#reverse(t, hold)) lifted++;
      if (released && lifted) await this.#notify(t, { user: makeRef(this.userEntity, owner!), kind: 'released', message: released, link: null, ref: refKey, cause: 'released' }, ctx.after);
      const message = render(this.messages.reportDismissed, { reported });
      if (newer !== null) return { lifted, resolved: await this.#resolveReports(t, refKey, 'no_violation', message, newer, ctx.after) };
      await t.insert('enforcements', {
        id: newId('enf'),
        ref: refKey,
        effect: 'dismiss',
        coopActionId: null,
        policies: [],
        decidedBy: 'moderator',
        actor: null,
        reason: null,
        subject: null,
        state: null,
        appealable: false,
        banked: null,
        eventHashes: null,
        createdAt: nowIso(),
        reversedAt: null,
        seq: nextSeq(),
        reversedSeq: null,
      });
      return { lifted, resolved: await this.#resolveReports(t, refKey, 'no_violation', message, Infinity, ctx.after) };
    });
    for (const report of resolved) ctx.after.push(() => this.#emit('report.resolved', { report, event }));
    if (newer !== null) this.#refuse(event, row, 'Ignore is for an older version of the item; only what came before the next version is dismissed', ctx);
    return `dismissed${newer !== null ? ' an older version' : ''}; resolved ${resolved.length} report(s)${lifted ? `; lifted ${lifted} hold(s)` : ''}`;
  }

  async #applyAppeal(event: ModerationEvent, ctx: Dispatch): Promise<string> {
    const read = ctx.t ?? this.storage;
    // Idempotent through the ledger: a retried or replayed appeal decision finds the appeal decided.
    const appeal = await read.get('appeals', event.appeal!.id);
    if (!appeal) return 'ignored: unknown appeal';
    if (appeal.status === 'accepted' || appeal.status === 'rejected') return `already ${appeal.status}`;
    const enforcement = (await read.get('enforcements', appeal.enforcementId))!;
    const ref = parseRef(enforcement.ref)!;
    const accepted = event.appeal!.decision === 'accept';
    const reverse = accepted && !enforcement.reversedAt;
    if (reverse) {
      if (enforcement.banked?.contentId != null) {
        const removeFromBank = (this.media as MediaHooks | undefined)?.removeFromBank;
        if (!removeFromBank) throw new Error(`enforcement ${enforcement.id} banked media but no media plugin is configured`);
        await race(Promise.resolve(removeFromBank(enforcement.banked.bank, enforcement.banked.contentId)), ctx.signal);
      }
      const undo = this.config.actions[enforcement.effect]?.undo;
      if (undo) await this.#runEffect(undo, { ref, event, enforcement, reversal: true }, ctx.signal);
    }
    await this.#test.afterEffects?.(event);
    const target = await this.#describe(ref, 'own', undefined, ctx.t?.handle);
    await this.#test.beforeLedgerTx?.(event);
    const done = await ctx.write(async (t) => {
      await t.lock('ref', enforcement.ref);
      const current = (await t.get('appeals', appeal.id))!;
      if (current.status === 'accepted' || current.status === 'rejected') return { already: current.status };
      if (reverse && (await this.#reverse(t, enforcement))) {
        // An accepted appeal is a moderator decision: it also lifts what the upload gate did.
        for (const e of await this.#active(t, enforcement.ref)) if (e.decidedBy === 'gate') await this.#reverse(t, e);
      }
      await t.update('appeals', { id: appeal.id }, { status: accepted ? 'accepted' : 'rejected', decidedAt: nowIso() });
      await this.#notify(
        t,
        {
          user: makeRef(this.userEntity, appeal.userId),
          kind: accepted ? 'appeal_accepted' : 'appeal_rejected',
          message: render(accepted ? this.messages.appealAccepted : this.messages.appealRejected, { target }),
          link: this.#links.appeal,
          ref: enforcement.ref,
          cause: 'appeal_decided',
        },
        ctx.after,
      );
      return { decided: (await t.get('appeals', appeal.id))!, enforcement: (await t.get('enforcements', enforcement.id))! };
    });
    if ('already' in done) return `already ${done.already}`;
    ctx.after.push(() => this.#emit('appeal.decided', { appeal: done.decided, enforcement: done.enforcement, event }));
    return accepted ? `appeal accepted; reversed${enforcement.banked?.contentId != null && reverse ? `; removed from ${enforcement.banked.bank}` : ''}` : 'appeal rejected';
  }

  /**
   * Resolves the item's open reports (only those made in a millisecond before sequence number
   * `before`, when given). Only reports Coop has accepted are resolved: one still pending delivery
   * will join or open a Coop job of its own and get its own decision.
   */
  async #resolveReports(t: StorageTx, refKey: string, resolution: 'actioned' | 'no_violation', message: string, before: number, after: (() => unknown)[]): Promise<ReportRow[]> {
    const open = reportsBefore(await t.find('reports', { target: refKey, status: 'submitted' }, { orderBy: 'createdAt' }), before);
    const now = nowIso();
    const resolved: ReportRow[] = [];
    for (const r of open) {
      if (!(await t.update('reports', { id: r.id, status: 'submitted' }, { status: 'resolved', resolution, resolvedAt: now })).length) continue;
      await this.#notify(t, { user: makeRef(this.userEntity, r.reporter), kind: 'report_resolved', message, link: this.#links.reports, ref: refKey, cause: 'report_resolved' }, after);
      resolved.push({ ...r, status: 'resolved', resolution, resolvedAt: now });
    }
    return resolved;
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
  async #describe(ref: EntityRef, perspective: 'own' | 'other', data: EntityData | null | undefined, tx: unknown): Promise<string> {
    const entity = this.config.entities[ref.entity]!;
    const d = data === undefined ? await this.#load(ref, tx).catch(() => null) : data;
    const noun = entity.noun ?? ref.entity;
    const displayField = entity.roles?.displayName;
    const custom = this.#o.describe?.[ref.entity];
    const name = d ? ((custom ? await this.#hook(`describe.${ref.entity}`, tx, (o) => custom(d, o)) : undefined) ?? (displayField ? String(d[displayField] ?? '') : '')) : '';
    if (entity.kind === 'user') return perspective === 'own' ? 'your account' : name ? `the user ${name}` : 'a user';
    const quoted = name && !custom ? `"${name}"` : name;
    if (perspective === 'own') return quoted ? `your ${noun} ${quoted}` : `your ${noun}`;
    return quoted ? `the ${noun} ${quoted}` : `a ${noun}`;
  }

  // ---------------------------------------------------------------- queries

  async #enforcementView(t: StorageTx, e: EnforcementRow): Promise<EnforcementView> {
    const action = this.config.actions[e.effect];
    const [appeal] = await t.find('appeals', { enforcementId: e.id }, { limit: 1 });
    return {
      id: e.id,
      ref: e.ref,
      entity: parseRef(e.ref)!.entity,
      effect: e.effect,
      label: action?.label ?? action?.name ?? GATE_LABELS[e.effect] ?? e.effect,
      state: e.state,
      policies: e.policies.map((p) => p.name ?? p.id),
      reason: e.reason,
      by: e.decidedBy,
      createdAt: e.createdAt,
      reversedAt: e.reversedAt,
      appeal: appeal ? { id: appeal.id, status: appeal.status } : null,
      canAppeal: e.appealable && !e.reversedAt && !appeal,
    };
  }

  async #views(t: StorageTx, rows: EnforcementRow[]): Promise<EnforcementView[]> {
    const out: EnforcementView[] = [];
    for (const e of rows) out.push(await this.#enforcementView(t, e));
    return out;
  }

  /** Decisions about a user (their content and their account), newest first. */
  enforcementsFor(user: EntityRef, opts: TxOptions<Tx> = {}): Promise<EnforcementView[]> {
    return this.#tx('enforcementsFor', opts.tx, async (t) =>
      this.#views(t, (await t.find('enforcements', { subject: user.id }, { orderBy: 'seq', desc: true })).filter((e) => e.effect !== 'dismiss')),
    );
  }

  enforcement(id: string, opts: TxOptions<Tx> = {}): Promise<EnforcementView | null> {
    return this.#tx('enforcement', opts.tx, async (t) => {
      const e = await t.get('enforcements', id);
      return e ? this.#enforcementView(t, e) : null;
    });
  }

  status(ref: EntityRef, opts: TxOptions<Tx> = {}): Promise<StatusView> {
    return this.#tx('status', opts.tx, (t) => this.#status(t, ref));
  }

  async #status(t: StorageTx, ref: EntityRef): Promise<StatusView> {
    const active = (await this.#active(t, formatRef(ref))).filter((e) => e.effect !== 'dismiss');
    const withState = active.filter((e) => e.state).at(-1);
    const kind = this.config.entities[ref.entity]?.kind;
    return {
      ref: formatRef(ref),
      state: withState?.state ?? (kind === 'user' ? 'active' : 'published'),
      enforcements: await this.#views(t, active),
    };
  }

  /** What the UI needs about the signed-in user. */
  me(user: EntityRef, opts: TxOptions<Tx> = {}): Promise<AccountView> {
    return this.#tx('me', opts.tx, async (t) => {
      const status = await this.#status(t, user);
      const suspension = status.enforcements.filter((e) => e.state === 'suspended').at(-1);
      return {
        user: { id: user.id },
        active: status.state !== 'suspended',
        suspension: suspension ? { enforcementId: suspension.id, policies: suspension.policies } : null,
        unread: this.hasInbox ? await t.count('notifications', { userId: user.id, readAt: null }) : 0,
      };
    });
  }

  isActive(user: EntityRef, opts: TxOptions<Tx> = {}): Promise<boolean> {
    return this.#tx('isActive', opts.tx, async (t) => (await this.#status(t, user)).state !== 'suspended');
  }

  reportsBy(user: EntityRef, opts: TxOptions<Tx> = {}): Promise<ReportView[]> {
    return this.#tx('reportsBy', opts.tx, async (t) =>
      (await t.find('reports', { reporter: user.id }, { orderBy: 'createdAt', desc: true })).map((r) => ({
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
      })),
    );
  }

  /**
   * Record a decision made outside Coop (e.g. the media gate). `subject` defaults to the item's
   * owner; `notice` (placeholder {target}) is sent to them as a notification of kind `effect`.
   */
  async recordEnforcement(
    input: {
      ref: EntityRef;
      effect: string;
      state?: string;
      by?: EnforcementRow['decidedBy'];
      policies?: EnforcementRow['policies'];
      reason?: string;
      subject?: string | null;
      notice?: string | false;
    },
    opts: TxOptions<Tx> = {},
  ): Promise<EnforcementRow> {
    let after: (() => unknown)[] = [];
    const row = await this.#tx(
      'recordEnforcement',
      opts.tx,
      async (t) => {
        // Per attempt: a retried transaction drops what the failed attempt queued.
        after = [];
        await t.lock('ref', formatRef(input.ref));
        const h = t.handle;
        const data = input.subject === undefined || input.notice ? await this.#load(input.ref, h).catch(() => null) : null;
        const subject = input.subject !== undefined ? input.subject : data ? await this.#ownerOf(input.ref, data, h) : null;
        const message = input.notice && subject ? render(input.notice, { target: await this.#describe(input.ref, 'own', data, h) }) : null;
        const row: EnforcementRow = {
          id: newId('enf'),
          ref: formatRef(input.ref),
          effect: input.effect,
          coopActionId: null,
          policies: input.policies ?? [],
          decidedBy: input.by ?? 'gate',
          actor: null,
          reason: input.reason ?? null,
          subject,
          state: input.state ?? null,
          appealable: false,
          banked: null,
          eventHashes: null,
          createdAt: nowIso(),
          reversedAt: null,
          seq: nextSeq(),
          reversedSeq: null,
        };
        await t.insert('enforcements', row);
        if (message) await this.#notify(t, { user: makeRef(this.userEntity, subject!), kind: input.effect, message, link: null, ref: row.ref, cause: 'gate' }, after, opts.tx !== undefined);
        return row;
      },
      RC_OR_SERIALIZABLE,
    );
    this.#runAfter(after);
    return row;
  }

  /** Sends `user` a notice of the app's own through the `notify` hook (`cause: 'app'`). */
  async notify(user: EntityRef, n: { kind: string; message: string; link?: string | null; ref?: string | null }, opts: TxOptions<Tx> = {}): Promise<void> {
    let after: (() => unknown)[] = [];
    const notice: Notice = { user, kind: n.kind, message: n.message, link: n.link ?? null, ref: n.ref ?? null, cause: 'app' };
    await this.#tx('notify', opts.tx, (t) => this.#notify(t, notice, (after = []), opts.tx !== undefined));
    this.#runAfter(after);
  }

  #runAfter(after: (() => unknown)[]): void {
    for (const f of after) {
      try {
        const r = f();
        if (r instanceof Promise) r.catch((e) => this.#log.error('[tskit] after-commit step failed', e));
      } catch (e) {
        this.#log.error('[tskit] after-commit step failed', e);
      }
    }
  }

  /**
   * Runs the `notify` hook in a savepoint of `t`. Its `afterCommit` callbacks join `after` only if
   * it succeeds; a throw rolls its writes back and the caller's transaction carries on.
   */
  async #notify(t: StorageTx, notice: Notice, after: (() => unknown)[], joined = false): Promise<void> {
    const hook = this.#notifyHook;
    if (!hook) return;
    const queued: (() => unknown)[] = [];
    const internal: NotifyInternal = { t, created: (row) => queued.push(() => this.#emit('notification.created', { notification: row })) };
    const ctx: NotifyContext<Tx> & { [NOTIFY_INTERNAL]: NotifyInternal } = {
      tx: t.handle as Tx,
      joined,
      afterCommit: (fn) => {
        if (joined) throw new Error('afterCommit is unavailable inside your transaction: use ctx.tx, or deliver after your own commit');
        queued.push(fn);
      },
      [NOTIFY_INTERNAL]: internal,
    };
    try {
      await t.savepoint(() => this.#hook('notify', t.handle, (o) => hook(notice, { ...ctx, tx: o.tx as Tx })));
      // Joined: the app's commit is out of sight, so nothing that claims a commit (notification.created) is emitted.
      if (!joined) after.push(...queued);
    } catch (error) {
      this.#log.error(`[tskit] notify hook failed (${notice.cause} ${notice.kind} to ${formatRef(notice.user)}); the decision stands without the notice`, error);
      // With the transaction's other after-commit steps: a rolled-back or retried attempt emits nothing.
      after.push(() => this.#emit('notify.failed', { notice, error }));
    }
  }

  /** Whether notices go to tskit's own inbox (`inboxNotify()`, the default). */
  get hasInbox(): boolean {
    return isInbox(this.#notifyHook);
  }

  inbox(user: EntityRef, opts: TxOptions<Tx> = {}) {
    return {
      /** Newest first; `limit` is clamped to 1–100. */
      list: (limit = 100) => {
        const n = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 100));
        return this.#tx('inbox', opts.tx, (t) => t.find('notifications', { userId: user.id }, { orderBy: 'seq', desc: true, limit: n }));
      },
      unreadCount: () => this.#tx('inbox', opts.tx, (t) => t.count('notifications', { userId: user.id, readAt: null })),
      markAllRead: () =>
        this.#tx('inbox', opts.tx, async (t) => {
          await t.update('notifications', { userId: user.id, readAt: null }, { readAt: nowIso() });
        }),
    };
  }

  webhookEvents(limit = 50, opts: TxOptions<Tx> = {}): Promise<WebhookEventRow[]> {
    return this.#tx('webhookEvents', opts.tx, (t) => t.find('webhook_events', {}, { orderBy: 'receivedAt', desc: true, limit }));
  }

  /**
   * Drops stored webhook deliveries (signed, replayable bodies) older than `retention`. The
   * ledger, items, reports, appeals and notifications are kept.
   */
  async prune(now = Date.now()): Promise<{ webhookEvents: number }> {
    this.#assertReady();
    const keepEvents = this.#o.retention?.webhookEventsMs ?? 7 * DAY_MS;
    let total = 0;
    for (let n = 1; n > 0; total += n) n = await this.storage.delete('webhook_events', { receivedAt: { lt: now - keepEvents } });
    return { webhookEvents: total };
  }

  /** Whether `viewer` may see `target`'s moderation state: its owner, or whom `canView` allows. */
  async canView(viewer: EntityRef, target: EntityRef, opts: TxOptions<Tx> = {}): Promise<'owner' | 'viewer' | false> {
    const data = await this.#load(target, opts.tx);
    if (!data) return false;
    if ((await this.#ownerOf(target, data, opts.tx)) === viewer.id) return 'owner';
    const canView = this.#o.canView;
    return canView && (await this.#hook('canView', opts.tx, (o) => canView({ viewer, target, data }, o))) ? 'viewer' : false;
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

  /** Stops the poller and prune timer: no new claims; awaits in-flight sends and leaves their claims (they expire). */
  async close(): Promise<void> {
    clearInterval(this.#pruneTimer);
    await this.#delivery.close();
  }
}

/** `Tx` is inferred from `storage` (`Storage<Tx>`): hooks and `{ tx }` options get its transaction type. */
export function createTrustSafety<M = undefined, Tx = unknown>(opts: TrustSafetyOptions<M, Tx>): TrustSafety<M, Tx> {
  return new TrustSafety(opts);
}
