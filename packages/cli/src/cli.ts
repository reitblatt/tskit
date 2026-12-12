import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import {
  CoopAdmin,
  entityFields,
  loadState,
  migrationFiles,
  migrationsSql,
  saveState,
  type Storage,
  stateFilePath,
  type TrustSafetyConfig,
  type TrustSafetyState,
  validateConfig,
  type WebhookEventRow,
} from '@tskit/core';
import { HmaClient } from '@tskit/media';

import { openStorage } from './db.js';

import { seedBanks } from './seed.js';
import { type Change, formatPlan, isPending, planSync, REMOTE_QUERY, type RemoteOrg, stateFromRemote } from './plan.js';

const USAGE = `Usage: tskit <command> [options]

Commands:
  sync                     Show what Coop needs to match tskit.config.js; --yes applies it,
                           seeds HMA banks and writes the state file
  doctor                   Check Coop, HMA, callbacks, the signing key, the webhook URL, media
                           reachability from HMA, and (with --db) item syncs, reports and appeals
  webhooks list            Recent webhook deliveries stored by the app (needs --db)
  webhooks replay <id>     Re-send a stored, signed delivery to the app ('latest' for the newest)
  migrate                  Apply the tskit migrations to the app's database (needs --db; creates
                           a missing SQLite file)
  migrations sql           The migrations' SQL for the app's own migration tool: one file per
                           migration with --out <dir>, else printed (--dialect postgres|sqlite,
                           [--prefix], [--schema], [--since <id>], [--out <dir>])

Options:
  --config <path>          Config file (default: tskit.config.js in the current directory)
  --yes                    Apply changes (sync)
  --wait-index             After seeding, wait until HMA's index matches the seeds (sync)
  --db <url|path>          App's database with the tskit tables: postgres://… or a SQLite file
                           (doctor, webhooks, migrate); or TSKIT_DB. Postgres needs pg in the app
  --prefix <prefix>        tskit table prefix (default tskit_)
  --schema <name>          Postgres schema of the tskit tables
  --dialect <dialect>      postgres or sqlite (migrations sql)
  --since <id>             Only the migrations after this one (migrations sql)
  --out <dir>              Write tskit_<id>.sql files into this directory (migrations sql)
  --url <url>              Where to replay to (default: config webhookUrl)
  --media-url <url>        A media URL the app hands to Coop, for HMA to fetch (doctor)
`;

interface Context {
  config: TrustSafetyConfig;
  configDir: string;
  statePath: string;
}

async function loadConfig(path?: string): Promise<Context> {
  const candidates = path ? [path] : ['tskit.config.js', 'tskit.config.mjs'];
  const file = candidates.map((p) => resolve(p)).find((p) => existsSync(p));
  if (!file) throw new Error(`No config found (${candidates.join(', ')})`);
  const configDir = dirname(file);
  const envFile = resolve(configDir, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const mod = (await import(pathToFileURL(file).href)) as { default?: TrustSafetyConfig };
  if (!mod.default) throw new Error(`${file} has no default export`);
  validateConfig(mod.default);
  return { config: mod.default, configDir, statePath: stateFilePath(mod.default, configDir) };
}

function adminFor(config: TrustSafetyConfig): CoopAdmin {
  return new CoopAdmin({
    url: config.coop.url,
    email: config.coop.admin?.email ?? process.env.COOP_ADMIN_EMAIL,
    password: config.coop.admin?.password ?? process.env.COOP_ADMIN_PASSWORD,
  });
}

async function fetchRemote(admin: CoopAdmin): Promise<RemoteOrg> {
  const d = await admin.gql<{ me: RemoteOrg['me']; myOrg: RemoteOrg['org']; hashBanks: RemoteOrg['hashBanks']; appealSettings: RemoteOrg['appealSettings'] }>(REMOTE_QUERY);
  return { me: d.me, org: d.myOrg, hashBanks: d.hashBanks, appealSettings: d.appealSettings };
}

function containsPending(v: unknown): boolean {
  if (isPending(v)) return true;
  if (Array.isArray(v)) return v.some(containsPending);
  if (v && typeof v === 'object') return Object.values(v).some(containsPending);
  return false;
}

async function applyChange(admin: CoopAdmin, change: Change): Promise<void> {
  if (containsPending(change.variables)) throw new Error(`${change.kind} ${change.name}: depends on something not created yet`);
  const data = await admin.gql<Record<string, unknown>>(change.mutation, change.variables);
  const result = data[change.resultField] as { __typename?: string; failures?: string[]; failureDetails?: unknown } | boolean;
  if (result && typeof result === 'object') {
    if (result.failures?.length) throw new Error(`${change.kind} ${change.name} failed: ${JSON.stringify(result.failureDetails)}`);
    // Some mutations return the object itself (Policy), others a Success | Error union.
    if ('title' in result || /Error$/.test(result.__typename ?? '')) throw new Error(`${change.op} ${change.kind} ${change.name} failed: ${JSON.stringify(result)}`);
  }
}

async function seedBanksFor(ctx: Context, state: TrustSafetyState, apply: boolean, waitIndex: boolean): Promise<void> {
  if (!Object.values(ctx.config.banks ?? {}).some((b) => b.seed?.length)) return;
  if (!ctx.config.hma?.url) throw new Error('banks have seeds but hma.url is not configured');
  await seedBanks({ config: ctx.config, state, hma: new HmaClient({ url: ctx.config.hma.url, timeoutMs: 15_000 }), apply, waitIndex });
}

async function sync(ctx: Context, opts: { yes: boolean; waitIndex: boolean }): Promise<number> {
  const admin = adminFor(ctx.config);
  let remote = await fetchRemote(admin);
  console.log(`Coop org: ${remote.org.name} (${remote.org.id}) at ${ctx.config.coop.url}`);
  let plan = planSync(ctx.config, remote);
  console.log(formatPlan(plan));
  if (!opts.yes && plan.changes.length) {
    console.log('\nRun with --yes to apply.');
    return 0;
  }
  for (let round = 0; plan.changes.length; round++) {
    if (round > 5) throw new Error('sync did not converge');
    const stage = Math.min(...plan.changes.map((c) => c.stage));
    for (const change of plan.changes.filter((c) => c.stage === stage)) {
      await applyChange(admin, change);
      console.log(`  ${change.op}d ${change.kind} ${change.name}`);
    }
    remote = await fetchRemote(admin);
    plan = planSync(ctx.config, remote);
  }
  let previous: TrustSafetyState | undefined;
  try {
    previous = loadState(ctx.statePath);
  } catch {
    previous = undefined;
  }
  const state = stateFromRemote(ctx.config, remote, ctx.config.coop.url, previous);
  await seedBanksFor(ctx, state, opts.yes, opts.waitIndex);
  if (opts.yes || !previous || JSON.stringify({ ...previous, syncedAt: '' }) !== JSON.stringify({ ...state, syncedAt: '' })) {
    saveState(ctx.statePath, state);
    console.log(`Wrote ${ctx.statePath}`);
  }
  return 0;
}

async function doctor(ctx: Context, opts: { db?: string; prefix?: string; schema?: string; mediaUrl?: string }): Promise<number> {
  let failed = 0;
  const ok = (msg: string) => console.log(`✓ ${msg}`);
  const bad = (msg: string) => {
    failed++;
    console.log(`✗ ${msg}`);
  };
  const warn = (msg: string) => console.log(`! ${msg}`);
  const { config } = ctx;

  const reachable = await fetch(`${config.coop.url}/api/v1/graphql?query=%7B__typename%7D`).then((r) => r.status < 500, () => false);
  if (!reachable) bad(`Coop not reachable at ${config.coop.url}`);
  else ok(`Coop reachable at ${config.coop.url}`);
  if (!config.coop.apiKey) bad('coop.apiKey is not set (COOP_API_KEY)');
  else if (reachable) {
    const res = await fetch(`${config.coop.url}/api/v1/policies/`, { headers: { 'x-api-key': config.coop.apiKey } });
    if (res.ok) ok('API key accepted');
    else bad(`API key rejected (${res.status})`);
  }

  let state: TrustSafetyState | null = null;
  try {
    state = loadState(ctx.statePath);
    ok(`state file ${ctx.statePath}`);
  } catch (e) {
    bad((e as Error).message);
  }

  if (reachable) {
    try {
      const remote = await fetchRemote(adminFor(config));
      const plan = planSync(config, remote);
      if (plan.changes.length) bad(`Coop has drifted from the config (${plan.changes.length} change(s)): run \`tskit sync\``);
      else ok('Coop matches the config');
      for (const w of plan.warnings) warn(w);
      if (state && state.orgId !== remote.org.id) bad(`state file is for org ${state.orgId}, but the admin login is in ${remote.org.id}`);
      if (state && state.publicSigningKey !== remote.org.publicSigningKey) bad('webhook signing key changed: run `tskit sync --yes` and restart the app');
      else if (state) ok('webhook signing key is current');
      for (const appeals of [false, true]) {
        if (appeals && !remote.org.hasAppealsEnabled) continue;
        const q = remote.org.mrtQueues.find((x) => x.isAppealsQueue === appeals && x.isDefaultQueue);
        if (q) ok(`default ${appeals ? 'appeals ' : ''}queue: ${q.name}`);
        else bad(`no default ${appeals ? 'appeals ' : ''}queue: Coop accepts reports and drops them (R7)`);
      }
    } catch (e) {
      bad(`Coop config check failed: ${(e as Error).message}`);
    }
  }

  // Only Coop can sign a request as Coop, so doctor can't send a "signed ping". It checks what it
  // can from here (the endpoint is up and verifies signatures) and, from the app's database,
  // whether a request Coop signed has ever arrived (which only happens if Coop can reach the URL).
  try {
    const res = await fetch(config.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) });
    if (res.status === 401) ok(`webhook endpoint up (from this host) and rejecting unsigned requests: ${config.webhookUrl}`);
    else bad(`webhook endpoint answered ${res.status} to an unsigned request (expected 401): ${config.webhookUrl}`);
  } catch (e) {
    bad(`webhook endpoint unreachable from this host: ${config.webhookUrl} (${(e as Error).message})`);
  }
  const host = new URL(config.webhookUrl).hostname;
  if (['localhost', '127.0.0.1'].includes(host) && !config.coop.url.includes(host)) {
    warn(`webhookUrl uses ${host}: Coop must run on this host to reach it`);
  }

  const db = opts.db ?? process.env.TSKIT_DB;
  const opened = db ? await openStorage(db, { ...opts, from: ctx.configDir }) : null;
  let storage = opened?.storage ?? null;
  try {
    if (storage) {
      const missing = await storage.missingMigrations();
      if (missing.length) {
        bad(`database is missing tskit migrations: ${missing.join(', ')}; run \`tskit migrate --db …\``);
        storage = null;
      }
    }
    if (storage) {
      const s = storage;
      const recent = await s.find('webhook_events', {}, { orderBy: 'receivedAt', desc: true, limit: 50 });
      const last = await lastFromCoop(recent, (hash) => s.find('webhook_events', { hash }));
      if (last) {
        const how = last.deliveryId ? `Coop-Delivery-Id ${last.deliveryId}` : 'first arrival of its body; a replay of a pruned delivery would look the same';
        ok(`Coop reaches the webhook URL: newest delivery from Coop arrived ${ago(last.receivedAt)} (${last.kind}${last.error ? ', failed in the app' : ''}; ${how})`);
      } else warn(`no delivery from Coop recorded yet: make a decision in Coop to confirm Coop can reach ${config.webhookUrl}`);
    } else {
      warn('not checked whether Coop reaches the webhook URL: pass --db <app database> (or TSKIT_DB) to look for deliveries Coop signed');
    }
    warn('Coop without durable delivery retries a failed webhook for under a second and never redelivers (R1): keep the app up while decisions are made');

    if (config.hma?.url) {
      const hma = new HmaClient({ url: config.hma.url });
      if (await hma.healthy()) {
        ok(`HMA reachable at ${config.hma.url}`);
        await checkMediaFromHma(hma, ctx, opts.mediaUrl, { ok, bad, warn });
      } else bad(`HMA not reachable at ${config.hma.url}`);
    }

    if (storage) {
      await checkDelivery(storage, { ok, bad, warn });
      const failedHooks = (await storage.find('webhook_events', { outcome: null })).filter((e) => e.error);
      if (failedHooks.length) warn(`${failedHooks.length} webhook delivery(ies) failed in the app; see \`tskit webhooks list\``);
    } else {
      warn('item syncs, reports and appeals not checked: pass --db <app database> (or TSKIT_DB)');
    }
  } finally {
    await opened?.close();
  }
  return failed ? 1 : 0;
}

const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 120 ? `${s}s ago` : s < 7200 ? `${Math.round(s / 60)} min ago` : s < 172_800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86_400)} days ago`;
};

type Out = { ok: (m: string) => void; bad: (m: string) => void; warn: (m: string) => void };

/** Item syncs (whichever mechanism called `syncItem`), reports and appeals that failed or are backing off. */
export async function checkDelivery(storage: Storage, out: Out): Promise<void> {
  const list = (rows: { key: string; lastError: string | null }[]) => {
    for (const r of rows.slice(0, 10)) console.log(`    ${r.key}: ${r.lastError ?? ''}`);
  };
  const rejected = await storage.find('items', { rejectedAt: { notNull: true } }, { orderBy: 'updatedAt', desc: true });
  if (rejected.length) {
    out.bad(`${rejected.length} item(s) rejected by Coop; each is sent again after its next edit:`);
    list(rejected.map((r) => ({ key: r.ref, lastError: r.lastError })));
  } else out.ok('no item rejected by Coop');
  const failing = await storage.find('items', { lastError: { notNull: true }, rejectedAt: null }, { orderBy: 'updatedAt', desc: true });
  if (failing.length) {
    out.warn(`${failing.length} item sync(s) failed on their last attempt and are retried:`);
    list(failing.map((r) => ({ key: r.ref, lastError: r.lastError })));
  }
  const pendingItems = (await storage.find('items', { attempts: { gt: 0 } })).filter((r) => r.queuedGen > r.doneGen).length;
  if (pendingItems) out.warn(`${pendingItems} enqueued item sync(s) backing off`);
  for (const table of ['reports', 'appeals'] as const) {
    const failed = await storage.find(table, { status: 'failed' }, { orderBy: 'createdAt', desc: true });
    if (failed.length) {
      out.bad(`${failed.length} ${table === 'reports' ? 'report' : 'appeal'}(s) rejected by Coop (failed):`);
      list(failed.map((r) => ({ key: r.id, lastError: r.lastError })));
    } else out.ok(`no failed ${table}`);
    const retrying = await storage.find(table, { status: 'pending', attempts: { gt: 0 } }, { orderBy: 'createdAt' });
    if (retrying.length) {
      out.warn(`${retrying.length} ${table === 'reports' ? 'report' : 'appeal'}(s) backing off:`);
      list(retrying.map((r) => ({ key: r.id, lastError: r.lastError })));
    }
  }
}

/**
 * HMA fetches media itself (bank additions, Coop's hash-bank signal), from inside its container.
 * Asking it to hash a real media URL proves that path, which a fetch from this host can't.
 */
async function checkMediaFromHma(
  hma: HmaClient,
  ctx: Context,
  url: string | undefined,
  out: Out,
): Promise<void> {
  if (!url) {
    const hasMedia = Object.values(ctx.config.entities).some((e) => entityFields(e).some((f) => f.type === 'image' || f.type === 'video'));
    if (hasMedia) out.warn('media not checked from HMA: pass --media-url <a URL the app hands to Coop>');
    return;
  }
  try {
    const hashes = await hma.hashUrl(url);
    out.ok(`HMA fetched and hashed a media URL (${Object.keys(hashes).join(', ') || 'no signals'}): ${redact(url)}`);
  } catch (e) {
    out.bad(`${(e as Error).message.replace(url, redact(url))}. HMA in Docker can't fetch localhost URLs: the media base URL must be reachable from its container (R10)`);
  }
}

/** Signed media URLs grant access until they expire: don't print the signature. */
const redact = (url: string) => url.replace(/([?&]sig=)[^&]+/, '$1…');

type DbOptions = { db?: string; prefix?: string; schema?: string };

/** The app's database from --db or TSKIT_DB, checked for the tskit migrations. */
async function requireDb(from: string, opts: DbOptions, migrated = true) {
  const db = opts.db ?? process.env.TSKIT_DB;
  if (!db) throw new Error('--db <app database> (or TSKIT_DB) is required');
  // `tskit migrate` (the only caller not requiring migrations) creates a missing SQLite file.
  const opened = await openStorage(db, { ...opts, from, create: !migrated });
  if (migrated) {
    const missing = await opened.storage.missingMigrations().catch(async (e) => {
      await opened.close();
      throw e;
    });
    if (missing.length) {
      await opened.close();
      throw new Error(`database is missing tskit migrations: ${missing.join(', ')}; run \`tskit migrate --db …\``);
    }
  }
  return opened;
}

async function webhooks(ctx: Context, sub: string | undefined, id: string | undefined, opts: DbOptions & { url?: string }): Promise<number> {
  const { storage, close } = await requireDb(ctx.configDir, opts);
  try {
    const events = await storage.find('webhook_events', {}, { orderBy: 'receivedAt', desc: true, limit: 50 });
    if (sub === 'list') {
      for (const e of events) {
        console.log(`${e.eventId}  ${new Date(e.receivedAt).toISOString()}  ${e.kind}  ${e.ref ?? ''}  ${e.error ? 'ERROR' : (e.outcome ?? '')}`);
      }
      return 0;
    }
    if (sub !== 'replay' || !id) throw new Error('usage: tskit webhooks replay <eventId|latest>');
    const event = id === 'latest' ? events.find((e) => e.signature) : ((await storage.find('webhook_events', { eventId: id }))[0] ?? (await storage.get('webhook_events', id)));
    if (!event?.signature) throw new Error(`no stored signed delivery ${id}`);
    const url = opts.url ?? ctx.config.webhookUrl;
    // Coop's signature has no timestamp, so a stored delivery still verifies (R3). Sent without a
    // Coop-Delivery-Id. The app's ledger refuses to re-apply a rule's decision reversed since, but
    // applies a moderator's decision again (design §3.4).
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'coop-signature': event.signature }, body: event.body });
    console.log(`${event.eventId} (${event.kind} ${event.ref ?? ''}) → ${url}: ${res.status} ${await res.text()}`);
    return res.ok ? 0 : 1;
  } finally {
    await close();
  }
}

async function migrate(from: string, opts: DbOptions): Promise<number> {
  const { storage, close } = await requireDb(from, opts, false);
  try {
    const applied = await storage.migrate();
    console.log(applied.length ? `applied ${applied.join(', ')}` : 'tskit migrations are up to date');
    return 0;
  } finally {
    await close();
  }
}

function printMigrations(opts: { dialect?: string; prefix?: string; schema?: string; since?: string; out?: string }): number {
  if (opts.dialect !== 'postgres' && opts.dialect !== 'sqlite') {
    throw new Error('usage: tskit migrations sql --dialect postgres|sqlite [--prefix <p>] [--schema <s>] [--since <id>] [--out <dir>]');
  }
  const naming = { dialect: opts.dialect, tablePrefix: opts.prefix, schema: opts.schema, since: opts.since } as const;
  if (!opts.out) {
    process.stdout.write(migrationsSql(naming));
    return 0;
  }
  mkdirSync(opts.out, { recursive: true });
  const files = migrationFiles(naming);
  for (const f of files) {
    writeFileSync(join(opts.out, f.name), f.sql);
    console.log(`wrote ${join(opts.out, f.name)}`);
  }
  if (!files.length) console.log('no migrations after --since');
  return 0;
}

/**
 * The newest stored delivery that Coop itself sent. Every stored delivery passed signature
 * verification, but `tskit webhooks replay` re-sends stored bodies. Replays carry no
 * Coop-Delivery-Id, so a row with one is Coop's; without ids, only a body's first arrival can be,
 * which misreports a replay once pruning removed the original.
 */
export async function lastFromCoop(recent: WebhookEventRow[], sameBody: (hash: string) => Promise<WebhookEventRow[]> | WebhookEventRow[]): Promise<WebhookEventRow | undefined> {
  const withId = recent.find((e) => e.deliveryId);
  if (withId) return withId;
  for (const e of recent) if ((await sameBody(e.hash)).every((o) => o.receivedAt >= e.receivedAt)) return e;
  return undefined;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      yes: { type: 'boolean', default: false },
      'wait-index': { type: 'boolean', default: false },
      db: { type: 'string' },
      prefix: { type: 'string' },
      schema: { type: 'string' },
      dialect: { type: 'string' },
      since: { type: 'string' },
      out: { type: 'string' },
      url: { type: 'string' },
      'media-url': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, sub, arg] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  const dbOpts = { db: values.db, prefix: values.prefix, schema: values.schema };
  // No config needed: these only touch the database (a config's .env may still set TSKIT_DB).
  if (command === 'migrations' && sub === 'sql') return printMigrations(values);
  if (command === 'migrate') {
    const ctx = await loadConfig(values.config).catch(() => null);
    return migrate(ctx?.configDir ?? process.cwd(), dbOpts);
  }
  const ctx = await loadConfig(values.config);
  if (command === 'sync') return sync(ctx, { yes: values.yes!, waitIndex: values['wait-index']! });
  if (command === 'doctor') return doctor(ctx, { ...dbOpts, mediaUrl: values['media-url'] });
  if (command === 'webhooks') return webhooks(ctx, sub, arg, { ...dbOpts, url: values.url });
  console.error(USAGE);
  return 1;
}
