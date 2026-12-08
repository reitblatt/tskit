import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { CoopModerator } from './helpers/coop-moderator.js';

export default async function globalSetup() {
  const cfgPath = resolve(import.meta.dirname, '..', '.data', 'coop.json');
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  } catch {
    throw new Error(`Missing ${cfgPath}: run \`pnpm setup:coop\` once first.`);
  }
  const res = await fetch(`${cfg.coopUrl}/api/v1/policies/`, { headers: { 'x-api-key': process.env.COOP_API_KEY } });
  if (!res.ok) throw new Error(`Coop not reachable / API key rejected at ${cfg.coopUrl} (${res.status})`);
  // Start from empty review queues so leftovers from aborted runs can't
  // interfere (this Coop org is dedicated to this example).
  const mod = new CoopModerator();
  await mod.login();
  for (const q of Object.values(cfg.queues)) await mod.clearQueue(q.id);
}
