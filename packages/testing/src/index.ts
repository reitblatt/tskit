import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export * from './images.js';
export * from './moderator.js';

/** Path of the rootless Chromium bootstrap script (also installed as `tskit-install-browser`). */
export const installBrowserScript = fileURLToPath(new URL('../bin/install-browser.sh', import.meta.url));

/**
 * Env for Playwright's `launchOptions.env` pointing Chromium at libraries and fonts unpacked
 * by `tskit-install-browser`. Empty when the directory doesn't exist (system packages are used).
 */
export function browserEnv(dir = '.playwright-libs'): Record<string, string> {
  const libs = resolve(dir);
  if (!existsSync(libs)) return {};
  return {
    LD_LIBRARY_PATH: [`${libs}/root/usr/lib/x86_64-linux-gnu`, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
    ...(existsSync(`${libs}/fonts.conf`) ? { FONTCONFIG_FILE: `${libs}/fonts.conf` } : {}),
  };
}
