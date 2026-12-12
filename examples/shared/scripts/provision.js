#!/usr/bin/env node
// One command from nothing to a synced Coop org for a framework example:
//   pnpm --filter @tskit-examples/shared provision <framework>
// 1. Without COOP_API_KEY in examples/<framework>/.env, creates the example's own Coop org and
//    admin with Coop's create-org-and-user script (COOP_SERVER_DIR, default ~/coop/server) and
//    writes the key and login to that .env. Secrets are never printed.
// 2. Fills in SESSION_SECRET, MEDIA_URL_SECRET and MEDIA_BASE_URL if missing.
// 3. Runs `tskit sync --yes --wait-index` with the example's tskit.config.js: item types, policies,
//    actions, banks (seeded in HMA), rules, queues, callbacks; writes .tskit/state.json.
// Safe to re-run: an existing org is kept and sync only applies what differs.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

import { DOCKER_HOST_IP, framework } from '../frameworks.js';

const name = process.argv[2];
if (!name) {
  console.error('usage: provision <framework>');
  process.exit(2);
}
const fw = framework(name);
const shared = resolve(import.meta.dirname, '..');
const dir = resolve(shared, '..', name);
const configFile = join(dir, 'tskit.config.js');
if (!existsSync(configFile)) {
  console.error(`${configFile} not found: create the example first`);
  process.exit(1);
}

const envFile = join(dir, '.env');
const env = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
const added = [];
const set = (key, value) => {
  if (env[key]) return;
  env[key] = value;
  added.push(key);
};

if (!env.COOP_API_KEY) {
  const coopServer = process.env.COOP_SERVER_DIR ?? join(homedir(), 'coop', 'server');
  const script = join(coopServer, 'build', 'bin', 'create-org-and-user.js');
  if (!existsSync(script)) {
    console.error(`${script} not found: build Coop's server, or set COOP_SERVER_DIR`);
    process.exit(1);
  }
  const email = env.COOP_ADMIN_EMAIL ?? `tskit-${name}@example.com`;
  const password = randomBytes(18).toString('base64url');
  console.log(`creating Coop org "tskit ${fw.title} example" (admin ${email})`);
  const run = spawnSync(
    process.execPath,
    [
      '--env-file-if-exists=.env',
      script,
      ...['--name', `tskit ${fw.title} example`, '--email', email, '--website', `https://tskit-${name}.example.com`],
      ...['--firstName', 'tskit', '--lastName', `${fw.title} admin`, '--password', password],
    ],
    { cwd: coopServer, encoding: 'utf8' },
  );
  const apiKey = /API Key:\s*(\S+)/.exec(run.stdout ?? '')?.[1];
  const orgId = /Organization ID:\s*(\S+)/.exec(run.stdout ?? '')?.[1];
  if (run.status !== 0 || !apiKey) {
    // stderr has no secrets: the key and password only ever appear on stdout.
    console.error(`create-org-and-user failed (exit ${run.status}):\n${run.stderr}`);
    process.exit(1);
  }
  Object.assign(env, { COOP_API_KEY: apiKey, COOP_ADMIN_EMAIL: email, COOP_ADMIN_PASSWORD: password, COOP_ORG_ID: orgId ?? '' });
  added.push('COOP_API_KEY', 'COOP_ADMIN_EMAIL', 'COOP_ADMIN_PASSWORD', 'COOP_ORG_ID');
}
set('SESSION_SECRET', randomBytes(32).toString('hex'));
set('MEDIA_URL_SECRET', randomBytes(32).toString('hex'));
set('MEDIA_BASE_URL', `http://${DOCKER_HOST_IP}:${fw.port}`);

if (added.length) {
  const quote = (v) => (/^[\w@.:/+-]*$/.test(v) ? v : JSON.stringify(v));
  writeFileSync(envFile, `${Object.entries(env).map(([k, v]) => `${k}=${quote(v)}`).join('\n')}\n`, { mode: 0o600 });
  console.log(`${envFile}: set ${added.join(', ')}`);
}

const tskit = join(shared, 'node_modules', '.bin', 'tskit');
const sync = spawnSync(tskit, ['sync', '--yes', '--wait-index', '--config', configFile], { cwd: dir, stdio: 'inherit' });
process.exit(sync.status ?? 1);
