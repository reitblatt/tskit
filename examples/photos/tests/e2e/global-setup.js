// Preconditions for the E2E suite: real Coop + HMA up, org provisioned, and no leftover review
// jobs from earlier runs (Coop's review console serves one job at a time, oldest first).
import { CoopGraphql } from '../../src/ts/coopGraphql.js';
import { env, loadCoopConfig } from '../../src/config.js';

export default async function globalSetup() {
  const E = env();
  const cfg = loadCoopConfig();
  for (const [name, url] of [['Coop', `${E.coopUrl}/api/v1/graphql?query=%7B__typename%7D`], ['HMA', `${E.hmaUrl}/status`], ['Coop UI', E.coopUiUrl]]) {
    const ok = await fetch(url).then((r) => r.status < 500).catch(() => false);
    if (!ok) throw new Error(`${name} is not reachable at ${url}`);
  }
  const gql = new CoopGraphql({ baseUrl: E.coopUrl, email: E.coopAdminEmail, password: E.coopAdminPassword });
  for (const queueId of Object.values(cfg.queues)) {
    await gql.request(`mutation($q: ID!) { deleteAllJobsFromQueue(queueId: $q) { __typename } }`, { q: queueId });
  }
}
