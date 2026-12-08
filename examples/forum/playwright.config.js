import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig } from '@playwright/test';

if (existsSync(resolve(import.meta.dirname, '.env'))) process.loadEnvFile(resolve(import.meta.dirname, '.env'));

// Chromium's shared libs/fonts extracted by scripts/install-browser.sh when
// the host has no system packages (no root, no `--with-deps`).
const libs = resolve(import.meta.dirname, '.playwright-libs');
const browserEnv = existsSync(libs)
  ? {
      LD_LIBRARY_PATH: `${libs}/root/usr/lib/x86_64-linux-gnu:${process.env.LD_LIBRARY_PATH ?? ''}`,
      FONTCONFIG_FILE: `${libs}/fonts.conf`,
    }
  : {};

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
    launchOptions: { env: { ...process.env, ...browserEnv } },
  },
  webServer: {
    // Coop's action webhooks are configured to call http://localhost:4100,
    // so the app under test must run there. Fresh DB per run.
    command: 'rm -f .data/e2e.sqlite* && node --env-file-if-exists=.env src/server.js',
    url: 'http://localhost:4100/',
    reuseExistingServer: false,
    env: { PORT: '4100', DB_PATH: '.data/e2e.sqlite', ENABLE_DEBUG_ROUTES: '1' },
    stdout: 'pipe',
    timeout: 20_000,
  },
});
