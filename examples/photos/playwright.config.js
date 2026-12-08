import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig } from '@playwright/test';
import { browserEnv } from '@tskit/testing';

if (existsSync(resolve(import.meta.dirname, '.env'))) process.loadEnvFile(resolve(import.meta.dirname, '.env'));

export default defineConfig({
  testDir: './tests/e2e',
  // Tests share one Coop org and its review queues, and the moderator holds job locks.
  workers: 1,
  fullyParallel: false,
  timeout: 6 * 60_000, // the ban test waits for HMA's index rebuild (up to ~3 min)
  expect: { timeout: 30_000 },
  retries: 0,
  reporter: [['list']],
  globalSetup: './tests/e2e/global-setup.js',
  use: {
    baseURL: 'http://localhost:4200',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // Chromium libs/fonts unpacked by `tskit-install-browser` on hosts without system packages.
    launchOptions: { env: { ...process.env, ...browserEnv(resolve(import.meta.dirname, '.playwright-libs')) } },
  },
  webServer: {
    // Coop calls http://localhost:4200/tskit/webhook, so the app under test must run there. Fresh data per run.
    command: 'rm -rf .data/e2e && node --env-file-if-exists=.env src/server.js',
    url: 'http://localhost:4200/healthz',
    reuseExistingServer: false,
    // Fresh secrets per run unless .env sets them: the app refuses to start without them.
    env: {
      PORT: '4200',
      DATA_DIR: '.data/e2e',
      ENABLE_DEBUG_ROUTES: '1',
      SESSION_SECRET: process.env.SESSION_SECRET || randomBytes(32).toString('hex'),
      MEDIA_URL_SECRET: process.env.MEDIA_URL_SECRET || randomBytes(32).toString('hex'),
    },
    stdout: 'pipe',
    timeout: 20_000,
  },
});
