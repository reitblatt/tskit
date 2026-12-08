import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import {
  CoopAdmin,
  loadState,
  saveState,
  sqliteStorage,
  stateFilePath,
  type TrustSafetyConfig,
  type TrustSafetyState,
  validateConfig,
} from '@tskit/core';
import { HmaClient } from '@tskit/media';

import { type Change, formatPlan, isPending, planSync, REMOTE_QUERY, type RemoteOrg, stateFromRemote } from './plan.js';

const USAGE = `Usage: tskit <command> [options]

Commands:
  sync                     Show what Coop needs to match tskit.config.js; --yes applies it,
                           seeds HMA banks and writes the state file
  doctor                   Check Coop, HMA, callbacks, the signing key, the webhook URL and the outbox
  webhooks list            Recent webhook deliveries stored by the app (needs --db)
  webhooks replay <id>     Re-send a stored, signed delivery to the app ('latest' for the newest)

Options:
  --config <path>          Config file (default: tskit.config.js in the current directory)
  --yes                    Apply changes (sync)
  --wait-index             After seeding, wait until HMA's index matches the seeds (sync)
  --db <path>              App's SQLite database with the tskit tables (doctor, webhooks); or TSKIT_DB
  --url <url>              Where to replay to (default: config webhookUrl)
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

async function seedBanks(ctx: Context, state: TrustSafetyState, apply: boolean, waitIndex: boolean): Promise<void> {
  const banks = Object.entries(ctx.config.banks ?? {}).filter(([, b]) => b.seed?.length);
  if (!banks.length) return;
  if (!ctx.config.hma?.url) throw new Error('banks have seeds but hma.url is not configured');
  const hma = new HmaClient({ url: ctx.config.hma.url, timeoutMs: 15_000 });
  state.seeded ??= {};
  const seeds: { hmaName: string; bytes: Uint8Array }[] = [];
  for (const [key, bank] of banks) {
    const hmaName = state.banks[key]!.hmaName;
    for (const seed of bank.seed!) {
      const bytes = await seed.bytes();
      seeds.push({ hmaName, bytes });
      const seedKey = `${hmaName}:${seed.id}`;
      if (state.seeded[seedKey]) continue;
      if (!apply) {
        console.log(`+ seed bank ${bank.name} with ${seed.id}`);
        continue;
      }
      const res = await hma.addContent(hmaName, bytes, { content_id: `seed:${seed.id}` });
      state.seeded[seedKey] = res.id ?? true;
      console.log(`  seeded ${bank.name} with ${seed.id}`);
    }
  }
  if (apply && waitIndex) {
    // HMA matches new bank content only after its periodic index rebuild (R10).
    const deadline = Date.now() + 6 * 60_000;
    for (const s of seeds) {
      while (!(await hma.lookup(s.bytes, [s.hmaName])).matchedBanks.length) {
        if (Date.now() > deadline) throw new Error(`HMA index never picked up a seed in ${s.hmaName}`);
        console.log(`  waiting for HMA's index to include ${s.hmaName}...`);
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
    console.log("  HMA's index includes every seed");
  }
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
  await seedBanks(ctx, state, opts.yes, opts.waitIndex);
  if (opts.yes || !previous || JSON.stringify({ ...previous, syncedAt: '' }) !== JSON.stringify({ ...state, syncedAt: '' })) {
    saveState(ctx.statePath, state);
    console.log(`Wrote ${ctx.statePath}`);
  }
  return 0;
}

async function doctor(ctx: Context, opts: { db?: string }): Promise<number> {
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

  // An unsigned POST must come back 401: proves the endpoint is up and verifying.
  try {
    const res = await fetch(config.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) });
    if (res.status === 401) ok(`webhook endpoint up and rejecting unsigned requests: ${config.webhookUrl}`);
    else bad(`webhook endpoint answered ${res.status} to an unsigned request (expected 401): ${config.webhookUrl}`);
  } catch (e) {
    bad(`webhook endpoint unreachable from here: ${config.webhookUrl} (${(e as Error).message})`);
  }
  const host = new URL(config.webhookUrl).hostname;
  if (['localhost', '127.0.0.1'].includes(host) && !config.coop.url.includes(host)) {
    warn(`webhookUrl uses ${host}: Coop must run on this host to reach it`);
  }
  warn('Coop retries a failed webhook for under a second and never redelivers (R1): keep the app up while decisions are made');

  if (config.hma?.url) {
    const hma = new HmaClient({ url: config.hma.url });
    if (await hma.healthy()) ok(`HMA reachable at ${config.hma.url}`);
    else bad(`HMA not reachable at ${config.hma.url}`);
    warn("HMA in Docker can't fetch localhost media URLs: use an address reachable from its container (R10)");
  }

  const db = opts.db ?? process.env.TSKIT_DB;
  if (db) {
    const storage = sqliteStorage(db);
    const parked = storage.find('tskit_outbox', { status: 'parked' });
    const pending = storage.find('tskit_outbox', { status: 'pending' });
    if (parked.length) {
      bad(`${parked.length} outbox item(s) parked:`);
      for (const p of parked.slice(0, 10)) console.log(`    ${p.kind} ${p.key}: ${p.lastError}`);
    } else ok('no parked outbox items');
    if (pending.length) warn(`${pending.length} outbox item(s) waiting for delivery`);
    const failedHooks = storage.find('tskit_webhook_events', { outcome: null }).filter((e) => e.error);
    if (failedHooks.length) warn(`${failedHooks.length} webhook delivery(ies) failed in the app; see \`tskit webhooks list\``);
    storage.db.close();
  } else {
    warn('outbox not checked: pass --db <app sqlite> (or TSKIT_DB)');
  }
  return failed ? 1 : 0;
}

async function webhooks(ctx: Context, sub: string | undefined, id: string | undefined, opts: { db?: string; url?: string }): Promise<number> {
  const db = opts.db ?? process.env.TSKIT_DB;
  if (!db) throw new Error('--db <app sqlite> (or TSKIT_DB) is required');
  const storage = sqliteStorage(db);
  try {
    const events = storage.find('tskit_webhook_events', {}, { orderBy: 'receivedAt', desc: true, limit: 50 });
    if (sub === 'list') {
      for (const e of events) {
        console.log(`${e.eventId}  ${new Date(e.receivedAt).toISOString()}  ${e.kind}  ${e.ref ?? ''}  ${e.error ? 'ERROR' : (e.outcome ?? '')}`);
      }
      return 0;
    }
    if (sub !== 'replay' || !id) throw new Error('usage: tskit webhooks replay <eventId|latest>');
    const event = id === 'latest' ? events.find((e) => e.signature) : storage.find('tskit_webhook_events', { eventId: id })[0] ?? storage.get('tskit_webhook_events', id);
    if (!event?.signature) throw new Error(`no stored signed delivery ${id}`);
    const url = opts.url ?? ctx.config.webhookUrl;
    // Coop's signature has no timestamp, so a stored delivery still verifies (R3).
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'coop-signature': event.signature }, body: event.body });
    console.log(`${event.eventId} (${event.kind} ${event.ref ?? ''}) → ${url}: ${res.status} ${await res.text()}`);
    return res.ok ? 0 : 1;
  } finally {
    storage.db.close();
  }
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
      url: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, sub, arg] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  const ctx = await loadConfig(values.config);
  if (command === 'sync') return sync(ctx, { yes: values.yes!, waitIndex: values['wait-index']! });
  if (command === 'doctor') return doctor(ctx, { db: values.db });
  if (command === 'webhooks') return webhooks(ctx, sub, arg, { db: values.db, url: values.url });
  console.error(USAGE);
  return 1;
}
