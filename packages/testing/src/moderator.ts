import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CoopAdmin,
  type EntityRef,
  loadState,
  stateFilePath,
  toCoopId,
  type TrustSafetyConfig,
  type TrustSafetyState,
} from '@tskit/core';
import { HmaClient } from '@tskit/media';
import type { Page } from '@playwright/test';

const PAYLOAD_FIELDS = `
  __typename
  ... on ContentManualReviewJobPayload { item { id } reportHistory { reportId reporterId { id typeId } reason reportedAt policyId } }
  ... on UserManualReviewJobPayload { item { id } reportHistory { reportId reporterId { id typeId } reason reportedAt policyId } }
  ... on ContentAppealManualReviewJobPayload { item { id } appealId }
  ... on UserAppealManualReviewJobPayload { item { id } appealId }
`;

export interface JobPayload {
  __typename: string;
  item?: { id: string };
  appealId?: string;
  reportHistory?: { reportId: string; reporterId?: { id: string; typeId: string } | null; reason?: string | null; reportedAt: string; policyId?: string | null }[];
}

export interface ExistingJob {
  queueId: string;
  job: { id: string; payload: JobPayload };
}

export interface LockedJob {
  queueId: string;
  jobId: string;
  lockToken: string;
  payload: JobPayload;
}

export interface DecideOptions {
  policy?: string;
  reason?: string;
  /** Queue key from the config. Default: the default reports queue (or appeals queue for appeals). */
  queue?: string;
  /** Pick a specific job, e.g. by appeal id. */
  match?: (payload: JobPayload) => boolean;
  /** 'graphql' (default) is fast; 'console' clicks through Coop's real review UI in `page`. */
  via?: 'graphql' | 'console';
  page?: Page;
  /** Console only: actions to also apply to the item's author, by Coop action name. */
  alsoOnAuthor?: string[];
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Acts as a moderator in Coop for E2E tests, through the GraphQL API the review console uses.
 * Coop hands out jobs only via "dequeue oldest" with a 10-minute lock (forum C7), so finding
 * the job for one item means dequeuing until we hold it and releasing the rest.
 */
export class Moderator {
  readonly admin: CoopAdmin;
  readonly config: TrustSafetyConfig;
  readonly state: TrustSafetyState;
  readonly uiUrl: string;

  constructor(opts: { config: TrustSafetyConfig; state?: TrustSafetyState; configDir?: string; email?: string; password?: string; uiUrl?: string }) {
    this.config = opts.config;
    this.state = opts.state ?? loadState(stateFilePath(opts.config, opts.configDir));
    this.admin = new CoopAdmin({
      url: opts.config.coop.url,
      email: opts.email ?? opts.config.coop.admin?.email ?? process.env.COOP_ADMIN_EMAIL,
      password: opts.password ?? opts.config.coop.admin?.password ?? process.env.COOP_ADMIN_PASSWORD,
    });
    this.uiUrl = (opts.uiUrl ?? opts.config.coop.uiUrl ?? process.env.COOP_UI_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  }

  /** Loads `tskit.config.js` (and `.env` next to it) the way the CLI does. */
  static async fromConfig(path = 'tskit.config.js'): Promise<Moderator> {
    const file = resolve(path);
    const envFile = resolve(dirname(file), '.env');
    if (existsSync(envFile)) process.loadEnvFile(envFile);
    const config = ((await import(pathToFileURL(file).href)) as { default: TrustSafetyConfig }).default;
    return new Moderator({ config, configDir: dirname(file) });
  }

  coopItem(ref: EntityRef): { id: string; typeId: string } {
    const typeId = this.state.itemTypes[ref.entity];
    if (!typeId) throw new Error(`unknown entity '${ref.entity}'`);
    return { id: toCoopId(this.config.idPrefix, ref.id), typeId };
  }

  queueId(key?: string, appeals = false): string {
    const k =
      key ??
      Object.entries(this.config.queues ?? {}).find(([, q]) => Boolean(q.appeals) === appeals && q.default)?.[0] ??
      Object.entries(this.config.queues ?? {}).find(([, q]) => Boolean(q.appeals) === appeals)?.[0];
    const id = k && this.state.queues[k];
    if (!id) throw new Error(`no ${appeals ? 'appeals ' : ''}queue ${key ?? ''} in the config/state`);
    return id;
  }

  async jobsFor(ref: EntityRef): Promise<ExistingJob[]> {
    const item = this.coopItem(ref);
    const d = await this.admin.gql<{ getExistingJobsForItem: ExistingJob[] }>(
      `query($itemId: ID!, $typeId: ID!) { getExistingJobsForItem(itemId: $itemId, itemTypeId: $typeId) { queueId job { id payload { ${PAYLOAD_FIELDS} } } } }`,
      { itemId: item.id, typeId: item.typeId },
    );
    return d.getExistingJobsForItem;
  }

  /**
   * Rules Coop has evaluated against the item (its rule-execution history). Coop sends nothing
   * when no rule matches; a non-empty list with `passed: false` everywhere is the positive
   * evidence that it looked and found nothing.
   */
  async ruleExecutions(ref: EntityRef): Promise<{ ruleName: string; passed: boolean; ts: string }[]> {
    if (!this.admin.user) await this.admin.login();
    const d = await this.admin.gql<{ itemWithHistory: { executions?: { ruleName: string; passed: boolean; ts: string }[] } }>(
      `query($i: ItemIdentifierInput!) { itemWithHistory(itemIdentifier: $i) { ... on ItemHistoryResult { executions { ruleName passed ts } } } }`,
      { i: this.coopItem(ref) },
    );
    return d.itemWithHistory.executions ?? [];
  }

  /**
   * The user's current strike total in Coop, or null when Coop has no such user item. Coop records
   * strikes independently of the action's webhook, so poll this rather than the webhook.
   */
  async userStrikeCount(ref: EntityRef): Promise<number | null> {
    if (!this.admin.user) await this.admin.login();
    const d = await this.admin.gql<{ latestItemSubmissions: { userStrikeCount?: number }[] }>(
      `query($i: [ItemIdentifierInput!]!) { latestItemSubmissions(itemIdentifiers: $i) { ... on UserItem { userStrikeCount } } }`,
      { i: [this.coopItem(ref)] },
    );
    return d.latestItemSubmissions[0]?.userStrikeCount ?? null;
  }

  /** Waits until Coop has a review job for the item (reports and rule enqueues are async). */
  async waitForJob(ref: EntityRef, opts: { queue?: string; appeals?: boolean; match?: (p: JobPayload) => boolean; timeoutMs?: number } = {}): Promise<ExistingJob> {
    const queueId = opts.queue || opts.appeals !== undefined ? this.queueId(opts.queue, opts.appeals) : undefined;
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    for (;;) {
      const job = (await this.jobsFor(ref)).find((j) => (!queueId || j.queueId === queueId) && (opts.match ?? (() => true))(j.job.payload));
      if (job) return job;
      if (Date.now() > deadline) throw new Error(`no Coop job for ${ref.entity}:${ref.id} within ${opts.timeoutMs ?? 30_000}ms`);
      await sleep(1000);
    }
  }

  async #dequeue(queueId: string) {
    const d = await this.admin.gql<{ dequeueManualReviewJob: { lockToken: string; job: { id: string; payload: JobPayload } } | null }>(
      `mutation($q: ID!) { dequeueManualReviewJob(queueId: $q) { ... on DequeueManualReviewJobSuccessResponse { lockToken job { id payload { ${PAYLOAD_FIELDS} } } } } }`,
      { q: queueId },
    );
    return d.dequeueManualReviewJob;
  }

  async #release(queueId: string, jobId: string, lockToken: string) {
    await this.admin.gql(`mutation($i: ReleaseJobLockInput!) { releaseJobLock(input: $i) }`, { i: { queueId, jobId, lockToken } }).catch(() => {});
  }

  /** Finds and locks the job for an item. */
  async lock(ref: EntityRef, opts: { queue?: string; appeals?: boolean; match?: (p: JobPayload) => boolean; timeoutMs?: number } = {}): Promise<LockedJob> {
    if (!this.admin.user) await this.admin.login();
    const queueId = this.queueId(opts.queue, opts.appeals ?? false);
    const item = this.coopItem(ref);
    const match = opts.match ?? ((p: JobPayload) => p.item?.id === item.id);
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    while (Date.now() < deadline) {
      const existing = (await this.jobsFor(ref)).find((j) => j.queueId === queueId && match(j.job.payload));
      if (!existing) {
        await sleep(1000);
        continue;
      }
      const held: { job: { id: string }; lockToken: string }[] = [];
      try {
        for (let i = 0; i < 200; i++) {
          const r = await this.#dequeue(queueId);
          if (!r) break;
          if (match(r.job.payload)) return { queueId, jobId: r.job.id, lockToken: r.lockToken, payload: r.job.payload };
          held.push(r);
        }
      } finally {
        for (const r of held) await this.#release(queueId, r.job.id, r.lockToken);
      }
      // A job this reviewer already holds is not handed out again for 10 minutes. Coop locks
      // dequeued jobs with the reviewer's user id as the token (manualReviewToolService
      // dequeueNextJobWithLock({ lockToken: userId }); QueueOperations documents the
      // `lockToken === userId` convention), so it can be reopened directly.
      return { queueId, jobId: existing.job.id, lockToken: this.admin.user!.id, payload: existing.job.payload };
    }
    throw new Error(`no job for ${ref.entity}:${ref.id} in queue ${queueId} within ${opts.timeoutMs ?? 30_000}ms`);
  }

  /** Decide a report job: `effect` is an action key from the config, or 'dismiss' (Coop's "Ignore"). */
  async decide(ref: EntityRef, effect: string, opts: DecideOptions = {}): Promise<void> {
    if (opts.via === 'console') {
      if (!opts.page) throw new Error("via: 'console' needs a Playwright page");
      await this.open(opts.page, ref, opts);
      const decision = effect === 'dismiss' ? 'Ignore' : this.config.actions[effect]?.name;
      if (!decision) throw new Error(`unknown action '${effect}'`);
      await this.submitInConsole(opts.page, { decision, policy: this.#policyName(opts.policy), reason: opts.reason, alsoOnAuthor: opts.alsoOnAuthor });
      return;
    }
    const job = await this.lock(ref, opts);
    const item = this.coopItem(ref);
    const policyIds = opts.policy ? [this.#policyId(opts.policy)] : [];
    const component =
      effect === 'dismiss'
        ? { ignore: {} }
        : { userAction: { itemTypeId: item.typeId, itemIds: [item.id], actionIds: [this.#actionId(effect)], policyIds } };
    await this.#submit(job, component, opts.reason);
  }

  /** Decide the appeal job for an item. */
  async decideAppeal(ref: EntityRef, decision: 'accept' | 'reject', opts: Omit<DecideOptions, 'policy' | 'alsoOnAuthor'> & { appealId?: string } = {}): Promise<void> {
    const match = opts.match ?? (opts.appealId ? (p: JobPayload) => p.appealId === opts.appealId : (p: JobPayload) => p.item?.id === this.coopItem(ref).id);
    if (opts.via === 'console') {
      if (!opts.page) throw new Error("via: 'console' needs a Playwright page");
      await this.open(opts.page, ref, { ...opts, appeals: true, match });
      await this.submitInConsole(opts.page, { decision: decision === 'accept' ? 'Accept Appeal' : 'Reject Appeal', reason: opts.reason });
      return;
    }
    const job = await this.lock(ref, { ...opts, appeals: true, match });
    const appealId = job.payload.appealId;
    if (!appealId) throw new Error('locked job is not an appeal');
    await this.#submit(job, decision === 'accept' ? { acceptAppeal: { appealId } } : { rejectAppeal: { appealId } }, opts.reason);
  }

  async #submit(job: LockedJob, component: Record<string, unknown>, reason?: string): Promise<void> {
    const d = await this.admin.gql<{ submitManualReviewDecision: { __typename: string; success?: boolean; title?: string } }>(
      `mutation($input: SubmitDecisionInput!) { submitManualReviewDecision(input: $input) { __typename ... on SubmitDecisionSuccessResponse { success } ... on Error { title detail } } }`,
      {
        input: {
          queueId: job.queueId,
          jobId: job.jobId,
          lockToken: job.lockToken,
          reportHistory: (job.payload.reportHistory ?? []).map((r) => ({
            reportId: r.reportId,
            reason: r.reason ?? undefined,
            reportedAt: r.reportedAt,
            policyId: r.policyId ?? undefined,
            reporterId: r.reporterId ? { id: r.reporterId.id, typeId: r.reporterId.typeId } : undefined,
          })),
          reportedItemDecisionComponents: [component],
          relatedItemActions: [],
          decisionReason: reason,
        },
      },
    );
    const r = d.submitManualReviewDecision;
    if (!r.success) throw new Error(`Coop rejected the decision: ${JSON.stringify(r)}`);
  }

  /** Deletes every pending job in the config's queues, so leftovers from aborted runs can't interfere. */
  async resetQueues(): Promise<void> {
    for (const queueId of Object.values(this.state.queues)) {
      await this.admin.gql(`mutation($q: ID!) { deleteAllJobsFromQueue(queueId: $q) { __typename } }`, { q: queueId });
    }
  }

  // ---------------------------------------------------------------- Coop's review console

  async loginConsole(page: Page): Promise<void> {
    const email = this.config.coop.admin?.email ?? process.env.COOP_ADMIN_EMAIL!;
    const password = this.config.coop.admin?.password ?? process.env.COOP_ADMIN_PASSWORD!;
    await page.goto(`${this.uiUrl}/login`);
    await page.locator('input[type=text], input[type=email]').first().fill(email);
    await page.locator('input[type=password]').fill(password);
    await page.getByRole('button', { name: /log ?in|sign in/i }).click();
    await page.waitForURL(/\/dashboard/);
  }

  /**
   * Locks the item's job through the API (the console's "Start reviewing" serves the oldest
   * job, not ours) and opens it in the console. Logs in first if needed.
   */
  async open(page: Page, ref: EntityRef, opts: { queue?: string; appeals?: boolean; match?: (p: JobPayload) => boolean; timeoutMs?: number } = {}): Promise<LockedJob> {
    const job = await this.lock(ref, opts);
    const url = `${this.uiUrl}/dashboard/manual_review/queues/review/${job.queueId}/${encodeURIComponent(job.jobId)}/${job.lockToken}`;
    await page.goto(url);
    if (/\/login/.test(page.url())) {
      await this.loginConsole(page);
      await page.goto(url);
    }
    await page.getByTestId('manual-review-decision-action-list').waitFor();
    return job;
  }

  /**
   * Picks a decision (action name, 'Ignore', 'Accept Appeal', …) or several actions at once,
   * optional policy and reason, and submits.
   */
  async submitInConsole(page: Page, opts: { decision: string | string[]; policy?: string; reason?: string; alsoOnAuthor?: string[] }): Promise<void> {
    const list = page.getByTestId('manual-review-decision-action-list');
    for (const decision of [opts.decision].flat()) await list.getByText(decision, { exact: true }).click();
    for (const action of opts.alsoOnAuthor ?? []) await page.getByRole('button', { name: action, exact: true }).click();
    if (opts.policy) {
      const panel = page.locator('div.flex.flex-col.mb-4').filter({ has: page.locator('div.text-lg', { hasText: /^Policy$/ }) });
      await panel.locator('.ant-select-selector').click();
      await page.locator('.ant-select-tree-node-content-wrapper', { hasText: opts.policy }).first().click();
    }
    if (opts.reason) await page.getByPlaceholder('Reason for decision').fill(opts.reason);
    const submit = page.getByRole('button', { name: 'Submit' });
    for (let i = 0; i < 50 && !(await submit.isEnabled()); i++) await sleep(200);
    const response = page.waitForResponse((r) => r.url().includes('/graphql') && (r.request().postData() ?? '').includes('submitManualReviewDecision'));
    await submit.click();
    const json = (await (await response).json()) as { data?: { submitManualReviewDecision?: { success?: boolean } } };
    if (!json.data?.submitManualReviewDecision?.success) throw new Error(`Coop rejected the decision: ${JSON.stringify(json)}`);
  }

  #actionId(effect: string): string {
    const id = this.state.actions[effect];
    if (!id) throw new Error(`unknown action '${effect}'`);
    return id;
  }

  #policyId(policy: string): string {
    const key = this.config.policies[policy] ? policy : Object.entries(this.config.policies).find(([, p]) => p.name === policy)?.[0];
    const id = key && this.state.policies[key];
    if (!id) throw new Error(`unknown policy '${policy}'`);
    return id;
  }

  #policyName(policy?: string): string | undefined {
    if (!policy) return undefined;
    return this.config.policies[policy]?.name ?? policy;
  }

  // ---------------------------------------------------------------- HMA

  /** Waits until HMA's index matches `bytes` in a configured bank: additions take up to ~3 minutes (R10). */
  async waitForBankIndex(bankKey: string, bytes: Uint8Array, opts: { timeoutMs?: number; intervalMs?: number } = {}): Promise<void> {
    if (!this.config.hma?.url) throw new Error('hma.url is not configured');
    const hmaName = this.state.banks[bankKey]?.hmaName;
    if (!hmaName) throw new Error(`bank '${bankKey}' is not in the state file`);
    const hma = new HmaClient({ url: this.config.hma.url });
    const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60_000);
    while (!(await hma.lookup(bytes, [hmaName])).matchedBanks.length) {
      if (Date.now() > deadline) throw new Error(`HMA index did not pick up the content in ${bankKey}`);
      await sleep(opts.intervalMs ?? 5_000);
    }
  }
}

export const moderator = (opts: ConstructorParameters<typeof Moderator>[0]) => new Moderator(opts);
