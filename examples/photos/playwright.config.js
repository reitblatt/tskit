import { defineConfig } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const envFile = path.join(import.meta.dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

// Locally unpacked Chromium deps + fonts (scripts/install-browser-libs.sh); no root needed.
const root = path.join(import.meta.dirname, '.cache/root');
if (fs.existsSync(root)) {
  process.env.LD_LIBRARY_PATH = [path.join(root, 'usr/lib/x86_64-linux-gnu'), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  process.env.FONTCONFIG_FILE = path.join(root, 'etc/fonts/fonts.conf');
}

export default defineConfig({
  testDir: './tests/e2e',
  // Tests share one Coop org and drive its review console, which hands out one job at a time.
  workers: 1,
  fullyParallel: false,
  timeout: 6 * 60_000, // the ban test waits for HMA's index rebuild (up to ~3 min)
  expect: { timeout: 30_000 },
  reporter: [['list']],
  globalSetup: './tests/e2e/global-setup.js',
  use: {
    baseURL: process.env.APP_URL ?? 'http://localhost:4200',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node --env-file-if-exists=.env src/server.js',
    url: `${process.env.APP_URL ?? 'http://localhost:4200'}/healthz`,
    reuseExistingServer: true,
    timeout: 20_000,
    stdout: 'pipe',
  },
});
