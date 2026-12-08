import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import type { TrustSafetyConfig } from './config.js';

/** Coop ids for one environment, written by `tskit sync`. */
export interface TrustSafetyState {
  coopUrl: string;
  orgId: string;
  orgName?: string;
  webhookUrl: string;
  publicSigningKey: string;
  itemTypes: Record<string, string>;
  policies: Record<string, string>;
  actions: Record<string, string>;
  builtinActions?: { enqueueToMrt?: string };
  banks: Record<string, { id: string; name: string; hmaName: string }>;
  queues: Record<string, string>;
  rules: Record<string, string>;
  /** `hmaName:seedId` → HMA content id. */
  seeded?: Record<string, string | number | boolean>;
  syncedAt: string;
}

export function stateFilePath(config: TrustSafetyConfig, configDir: string = process.cwd()): string {
  const p = config.stateFile ?? '.tskit/state.json';
  return isAbsolute(p) ? p : resolve(configDir, p);
}

export function loadState(path: string): TrustSafetyState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`Missing ${path}: run \`tskit sync --yes\` first.`);
  }
  return JSON.parse(text) as TrustSafetyState;
}

export function saveState(path: string, state: TrustSafetyState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}
