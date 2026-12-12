// Playwright config for running the shared E2E suite (./e2e) against one framework example.
// An example's playwright.config.js is a few lines:
//
//   import { exampleConfig } from '@tskit-examples/shared/playwright';
//   export default exampleConfig({ dir: import.meta.dirname, name: 'express', start: 'node src/server.js' });
//
// Each run starts the example on its port with a fresh database and data directory (and, unless
// `secondInstance: false`, a web-only second instance on the same database), with debug routes on.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { defineConfig } from '@playwright/test';
import { browserEnv } from '@tskit/testing';

import { databaseUrl, DOCKER_HOST_IP, framework } from './frameworks.js';

const shared = import.meta.dirname;
const script = (name) => `node ${JSON.stringify(join(shared, 'scripts', name))}`;

/**
 * @param {object} o
 * @param {string} o.dir           The example's directory (`import.meta.dirname`).
 * @param {string} o.name          Its key in frameworks.js.
 * @param {string} o.start         Command that starts one instance in production mode, run in `dir`.
 *                                 It gets PORT, APP_URL, DATABASE_URL, DATA_DIR, MEDIA_BASE_URL,
 *                                 RUN_WORKER, ENABLE_DEBUG_ROUTES and the secrets as env vars.
 * @param {string} [o.build]       Command run once before the first instance starts (e.g. `next build`).
 * @param {string} [o.reset]       Extra reset command run before the first instance (e.g. clearing a Redis prefix).
 * @param {string} [o.databaseUrl] Default: Postgres `tskit_<name>_e2e`. SQLite examples pass a file under DATA_DIR.
 * @param {boolean} [o.secondInstance] Default true: run the two-instance test.
 * @param {Record<string, string>} [o.env] More env for both instances.
 * @param {number} [o.startTimeout] ms for an instance to answer /healthz. Default 60 s.
 */
export function exampleConfig(o) {
  const fw = framework(o.name);
  const envFile = resolve(o.dir, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  // The specs find the example (its tskit.config.js) and the second instance through these.
  process.env.TSKIT_EXAMPLE_DIR = o.dir;
  const second = o.secondInstance === false ? null : `http://localhost:${fw.second}`;
  if (second) process.env.E2E_SECOND_URL = second;
  else delete process.env.E2E_SECOND_URL;

  const dataDir = '.data/e2e';
  const dbUrl = o.databaseUrl ?? databaseUrl(o.name, true);
  const env = {
    DATABASE_URL: dbUrl,
    DATA_DIR: dataDir,
    ENABLE_DEBUG_ROUTES: '1',
    // .env's secrets if set, else fresh ones per run; both instances share them.
    SESSION_SECRET: process.env.SESSION_SECRET || randomBytes(32).toString('hex'),
    MEDIA_URL_SECRET: process.env.MEDIA_URL_SECRET || randomBytes(32).toString('hex'),
    ...o.env,
  };
  const instance = (port, worker) => ({
    ...env,
    PORT: String(port),
    APP_URL: `http://localhost:${port}`,
    // HMA runs in Docker and fetches media from the host's bridge address, not localhost.
    MEDIA_BASE_URL: `http://${DOCKER_HOST_IP}:${port}`,
    RUN_WORKER: worker ? '1' : '0',
  });
  const reset = [`${script('reset.js')} --dir ${dataDir}${/^postgres/.test(dbUrl) ? ` --db ${dbUrl}` : ''}`, o.reset, o.build].filter(Boolean).join(' && ');
  const timeout = o.startTimeout ?? 60_000;

  return defineConfig({
    testDir: join(shared, 'e2e'),
    outputDir: join(o.dir, 'test-results'),
    // One Coop org per example, its review queues shared by all tests, and the moderator holds job locks.
    workers: 1,
    fullyParallel: false,
    timeout: 6 * 60_000,
    expect: { timeout: 30_000 },
    retries: 0,
    reporter: [['list']],
    globalSetup: join(shared, 'e2e', 'global-setup.js'),
    use: {
      baseURL: `http://localhost:${fw.port}`,
      trace: 'retain-on-failure',
      screenshot: 'only-on-failure',
      // Chromium libs/fonts unpacked by `tskit-install-browser examples/shared/.playwright-libs` on hosts without system packages.
      launchOptions: { env: { ...process.env, ...browserEnv(join(shared, '.playwright-libs')) } },
    },
    webServer: [
      {
        // Coop calls http://localhost:<port>/tskit/webhook, so the app under test must run there.
        command: `${reset} && ${o.start}`,
        cwd: o.dir,
        url: `http://localhost:${fw.port}/healthz`,
        reuseExistingServer: false,
        env: instance(fw.port, true),
        stdout: 'pipe',
        timeout: timeout + (o.build ? 180_000 : 0),
      },
      ...(second
        ? [
            {
              // Web only, on the same database; starts once the first has reset it. Its sync jobs,
              // reports and appeals are sent by the first instance's worker.
              command: `${script('wait-for.js')} http://localhost:${fw.port}/healthz ${timeout + (o.build ? 180_000 : 0)} && ${o.start}`,
              cwd: o.dir,
              url: `${second}/healthz`,
              reuseExistingServer: false,
              env: instance(fw.second, false),
              stdout: 'pipe',
              timeout: 2 * timeout + (o.build ? 180_000 : 0),
            },
          ]
        : []),
    ],
  });
}
