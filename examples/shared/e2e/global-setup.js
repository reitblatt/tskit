// Preconditions: Coop's API and review console and HMA are up, the example's org is provisioned
// with its webhook at this example's port, and no review jobs are left from earlier runs.
import { join } from 'node:path';

import { Moderator } from '@tskit/testing';

export default async function globalSetup(config) {
  const dir = process.env.TSKIT_EXAMPLE_DIR;
  const mod = await Moderator.fromConfig(join(dir, 'tskit.config.js'));
  const { coop, hma } = mod.config;
  for (const [name, url] of [['Coop', `${coop.url}/api/v1/graphql?query=%7B__typename%7D`], ['HMA', `${hma.url}/status`], ['Coop UI', mod.uiUrl]]) {
    const ok = await fetch(url).then((r) => r.status < 500, () => false);
    if (!ok) throw new Error(`${name} is not reachable at ${url}`);
  }
  const res = await fetch(`${coop.url}/api/v1/policies/`, { headers: { 'x-api-key': process.env.COOP_API_KEY ?? '' } });
  if (!res.ok) throw new Error(`Coop rejected COOP_API_KEY (${res.status}): run the provision script for this example`);
  const want = `${config.projects[0].use.baseURL}/tskit/webhook`;
  if (mod.state.webhookUrl !== want) throw new Error(`the org's webhooks go to ${mod.state.webhookUrl}, not ${want}: run the provision script again`);
  // Start from empty review queues so leftovers from aborted runs can't interfere (the org is this example's own).
  await mod.admin.login();
  await mod.resetQueues();
}
