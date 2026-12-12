import { generateKeyPairSync, sign } from 'node:crypto';

import {
  classifyCoopResponse,
  CoopError,
  createTrustSafety,
  defineConfig,
  type EffectContext,
  memoryStorage,
  type Storage,
  type TrustSafetyOptions,
  type TrustSafetyState,
} from '@tskit/core';

export const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
export const signBody = (body: string) => sign('sha256', Buffer.from(body), keys.privateKey).toString('base64');

export const config = defineConfig({
  coop: { url: 'http://coop.test', apiKey: 'test-key' },
  webhookUrl: 'http://app.test/tskit/webhook',
  entities: {
    user: { kind: 'user', fields: { username: 'string!' }, roles: { displayName: 'username' } },
    post: {
      kind: 'content',
      fields: { title: 'string!', body: 'string!', author: 'ref:user!', createdAt: 'datetime', deleted: 'boolean' },
      roles: { displayName: 'title', creatorId: 'author', createdAt: 'createdAt', isDeleted: 'deleted' },
    },
    comment: {
      kind: 'content',
      fields: { body: 'string!', author: 'ref:user!', post: 'ref:post!' },
      roles: { creatorId: 'author', threadId: 'post' },
    },
    photo: { kind: 'content', fields: { image: 'image!', caption: 'string', owner: 'ref:user!' }, roles: { creatorId: 'owner' } },
  },
  policies: {
    spam: { name: 'Spam', type: 'SPAM' },
    harassment: { name: 'Harassment', userText: 'Bullying or harassment' },
  },
  actions: {
    remove: { name: 'Remove content', on: ['post', 'comment', 'photo'], undo: 'restore', state: 'removed', message: '{actor} removed {target} for violating {policies}.' },
    suspend: { name: 'Suspend user', on: ['user'], undo: 'unsuspend', state: 'suspended', message: 'Your account was suspended for violating {policies}.' },
    warn: { name: 'Warn user', on: ['user', 'post', 'comment'] },
    hold: { name: 'Hold photo', on: ['photo'], review: true, state: 'held', undo: 'approve', message: false },
    approve: { name: 'Approve photo', on: ['photo'], message: false },
    ban: { name: 'Remove and ban image', on: ['photo'], strikes: true, bank: 'knownBad', then: 'remove', undo: 'restore', state: 'removed' },
    suspendUploader: { name: 'Suspend uploader', on: ['photo', 'user'], target: 'creator', undo: 'unsuspend', state: 'suspended' },
  },
  banks: { knownBad: { name: 'Known bad' } },
  notifications: { links: { appeal: '/account', reports: '/reports' } },
});

export const state: TrustSafetyState = {
  coopUrl: 'http://coop.test',
  orgId: 'org1',
  webhookUrl: config.webhookUrl,
  publicSigningKey: publicKeyPem,
  itemTypes: { user: 'T_user', post: 'T_post', comment: 'T_comment', photo: 'T_photo' },
  policies: { spam: 'P_spam', harassment: 'P_harassment' },
  actions: { remove: 'A_remove', suspend: 'A_suspend', warn: 'A_warn', hold: 'A_hold', approve: 'A_approve', ban: 'A_ban', suspendUploader: 'A_suspendUploader' },
  banks: { knownBad: { id: '1', name: 'Known bad', hmaName: 'COOP_ORG1_KNOWN_BAD' } },
  queues: {},
  rules: {},
  syncedAt: new Date(0).toISOString(),
};

export class FakeCoop {
  calls: { kind: string; payload: unknown }[] = [];
  failWith: Error | null = null;
  submitItems = async (items: unknown) => this.#call('item', { items });
  submitReport = async (report: unknown) => ({ ...(await this.#call('report', report)), reportId: `coop-${this.calls.length}` });
  submitAppeal = async (appeal: unknown) => this.#call('appeal', appeal);
  async #call(kind: string, payload: unknown) {
    if (this.failWith) throw this.failWith;
    this.calls.push({ kind, payload });
    return {};
  }
}

export const coopError = (status: number, body?: unknown) =>
  new CoopError(`HTTP ${status}`, { status, body, retryable: classifyCoopResponse(status, body) !== 'rejected' });

/** The delivery clock: claims, backoff and `next_attempt_at` read it; tests move it. */
export class Clock {
  t = Date.now();
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

/** A tiny app: users, posts, comments, photos in maps; effects record what they did. Ready unless `ready: false`. */
/** `bankIdBase`: HMA content ids start above it; instances sharing one bank need bases of their own. */
export async function makeApp(opts: { storage?: Storage; overrides?: Partial<TrustSafetyOptions<unknown>>; ready?: boolean; bankIdBase?: number } = {}) {
  const db = {
    users: new Map<string, { username: string; suspended?: boolean }>(),
    posts: new Map<string, { title: string; body: string; author: string; removed?: boolean; deleted?: boolean }>(),
    comments: new Map<string, { body: string; author: string; post: string }>(),
    photos: new Map<string, { caption: string; owner: string; status: string }>(),
  };
  const effectLog: string[] = [];
  const banked: string[] = [];
  const unbanked: string[] = [];
  const record = (name: string, apply?: (ctx: EffectContext) => void) => (ctx: EffectContext) => {
    effectLog.push(`${name} ${ctx.ref.entity}:${ctx.ref.id}`);
    apply?.(ctx);
  };
  const coop = new FakeCoop();
  const clock = new Clock();
  const ts = createTrustSafety({
    config,
    state,
    storage: opts.storage ?? memoryStorage(),
    coop,
    delivery: { intervalMs: false },
    testHooks: { now: clock.now },
    log: { info() {}, warn() {}, error() {} },
    load: {
      user: (id) => db.users.get(id) ?? null,
      post: (id) => db.posts.get(id) ?? null,
      comment: (id) => db.comments.get(id) ?? null,
      photo: (id) => (db.photos.has(id) ? { ...db.photos.get(id), image: `http://app.test/media/${id}.png` } : null),
    },
    relations: {
      thread: (threadRef) =>
        [...db.comments.entries()].filter(([, c]) => c.post === threadRef.id).map(([id]) => ({ entity: 'comment', id })),
      byCreator: (u) => [...db.posts.entries()].filter(([, p]) => p.author === u.id).map(([id]) => ({ entity: 'post', id })),
    },
    effects: {
      remove: record('remove', (c) => {
        const p = db.posts.get(c.ref.id);
        if (p) p.removed = true;
      }),
      restore: record('restore', (c) => {
        const p = db.posts.get(c.ref.id);
        if (p) p.removed = false;
      }),
      suspend: record('suspend', (c) => (db.users.get(c.ref.id)!.suspended = true)),
      unsuspend: record('unsuspend', (c) => (db.users.get(c.ref.id)!.suspended = false)),
      warn: record('warn'),
      hold: record('hold'),
      approve: record('approve'),
      ban: record('ban'),
    },
    describe: { user: (u) => `@${u.username}` },
    canReport: () => true,
    media: () => ({
      addToBank: async (bank: string, ref: { id: string }) => {
        banked.push(`${bank}:${ref.id}`);
        return { id: (opts.bankIdBase ?? 40) + banked.length };
      },
      removeFromBank: async (bank: string, contentId: number | string) => {
        unbanked.push(`${bank}:${contentId}`);
      },
    }),
    ...opts.overrides,
  });
  db.users.set('u_author', { username: 'author' });
  db.users.set('u_rep', { username: 'reporter' });
  db.users.set('u_rep2', { username: 'reporter2' });
  db.posts.set('p_1', { title: 'Cheap watches', body: 'buy now', author: 'u_author' });
  db.comments.set('c_1', { body: 'first', author: 'u_rep', post: 'p_1' });
  db.comments.set('c_2', { body: 'rude', author: 'u_author', post: 'p_1' });
  db.photos.set('ph_1', { caption: 'sunset', owner: 'u_author', status: 'published' });
  if (opts.ready !== false) await ts.ready();
  return { ts, db, coop, clock, effectLog, banked, unbanked };
}

/** Builds an action webhook body the way Coop's ActionPublisher does. */
export function actionBody(opts: {
  effect: string;
  item: { id: string; typeId: string };
  creator?: string;
  moderator?: boolean;
  rule?: string;
  policies?: { id: string; name: string }[];
  reason?: string;
  reporters?: string[];
}): string {
  return JSON.stringify({
    action: { id: state.actions[opts.effect] },
    ...(opts.moderator ? { actorEmail: 'mod@example.com' } : {}),
    ...(opts.creator ? { creator: { id: opts.creator, typeId: 'T_user' } } : {}),
    custom: {
      tskit: { effect: opts.effect },
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...(opts.reporters ? { reportHistory: opts.reporters.map((id) => ({ reporter: { id, typeId: 'T_user' } })) } : {}),
    },
    ...(opts.reason ? { decisionReason: opts.reason } : {}),
    item: { ...opts.item, typeName: 'X' },
    policies: (opts.policies ?? [{ id: 'P_spam', name: 'Spam' }]).map((p) => ({ ...p, penalty: 'NONE' })),
    rules: opts.rule ? [{ id: 'R1', name: opts.rule }] : [],
    userStrikeCount: 0,
  });
}

export type App = Awaited<ReturnType<typeof makeApp>>;

export async function deliver(ts: App['ts'], body: string, signature: string | null = signBody(body)) {
  return ts.handleWebhook({ rawBody: Buffer.from(body), signature });
}
