// Preconditions: Coop, its review console and HMA are up, the org is synced, and no review jobs
// are left over from earlier runs.
import { resolve } from 'node:path';

import { Moderator } from '@tskit/testing';

export default async function globalSetup() {
  const mod = await Moderator.fromConfig(resolve(import.meta.dirname, '..', '..', 'tskit.config.js'));
  const { coop, hma } = mod.config;
  for (const [name, url] of [['Coop', `${coop.url}/api/v1/graphql?query=%7B__typename%7D`], ['HMA', `${hma.url}/status`], ['Coop UI', mod.uiUrl]]) {
    const ok = await fetch(url).then((r) => r.status < 500, () => false);
    if (!ok) throw new Error(`${name} is not reachable at ${url}`);
  }
  await mod.admin.login();
  await mod.resetQueues();
}
