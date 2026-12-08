import { resolve } from 'node:path';

import { Moderator } from '@tskit/testing';

export default async function globalSetup() {
  const mod = await Moderator.fromConfig(resolve(import.meta.dirname, '..', 'tskit.config.js'));
  const res = await fetch(`${mod.config.coop.url}/api/v1/policies/`, { headers: { 'x-api-key': process.env.COOP_API_KEY } });
  if (!res.ok) throw new Error(`Coop not reachable / API key rejected at ${mod.config.coop.url} (${res.status})`);
  // Start from empty review queues so leftovers from aborted runs can't
  // interfere (this Coop org is dedicated to this example).
  await mod.admin.login();
  await mod.resetQueues();
}
