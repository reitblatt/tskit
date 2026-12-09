import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig } from '@playwright/test';
import { browserEnv } from '@tskit/testing';

if (existsSync(resolve(import.meta.dirname, '.env'))) process.loadEnvFile(resolve(import.meta.dirname, '.env'));

const E2E_DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://postgres:postgres123@localhost:5432/tskit_forum_e2e';

export default defineConfig({
  testDir: './tests',
  // Tests share one Coop org and its review queues, and the moderator holds
  // job locks; run them one at a time.
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  retries: 0,
  reporter: [['list']],
  globalSetup: './tests/global-setup.js',
  use: {
    baseURL: 'http://localhost:4100',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // Chromium libs/fonts unpacked by `tskit-install-browser` on hosts without system packages.
    launchOptions: { env: { ...process.env, ...browserEnv(resolve(import.meta.dirname, '.playwright-libs')) } },
  },
  webServer: [
    {
      // Coop's webhooks are configured to call http://localhost:4100/tskit/webhook,
      // so the app under test must run there. Fresh database per run.
      command: 'node --env-file-if-exists=.env scripts/reset-db.js && node --env-file-if-exists=.env src/server.js',
      url: 'http://localhost:4100/',
      reuseExistingServer: false,
      // Runs the pg-boss sync worker and tskit's poller for both instances.
      env: { PORT: '4100', DATABASE_URL: E2E_DATABASE_URL, ENABLE_DEBUG_ROUTES: '1', FORUM_WORKER: '1' },
      stdout: 'pipe',
      timeout: 30_000,
    },
    {
      // A second, web-only instance on the same database (the two-process test); it starts once the
      // first has reset it. Its sync jobs, reports and appeals are sent by the first one's worker.
      command: 'node scripts/wait-for.js http://localhost:4100/ && node --env-file-if-exists=.env src/server.js',
      url: 'http://localhost:4101/',
      reuseExistingServer: false,
      env: { PORT: '4101', DATABASE_URL: E2E_DATABASE_URL, ENABLE_DEBUG_ROUTES: '1', FORUM_WORKER: '0' },
      stdout: 'pipe',
      timeout: 60_000,
    },
  ],
});
