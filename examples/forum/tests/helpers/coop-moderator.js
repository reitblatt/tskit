// Test helper acting as the Coop moderator through Coop's real GraphQL API
// (the same API the review UI uses), authenticated as the org admin.
//
// Coop's review console only hands out jobs via `dequeueManualReviewJob`
// (oldest first, locked to the caller for 10 minutes), and the job page URL
// needs that lock token. To open *our* job in the UI we dequeue until we hold
// it, then release every other lock we picked up on the way.

import { CoopAdmin } from '../../scripts/coop-admin.js';

const ITEM_FIELDS = `
  __typename
  ... on ContentManualReviewJobPayload { item { id } }
  ... on UserManualReviewJobPayload { item { id } }
  ... on ContentAppealManualReviewJobPayload { item { id } appealId }
  ... on UserAppealManualReviewJobPayload { item { id } appealId }
`;

export class CoopModerator extends CoopAdmin {
  constructor() {
    super({
      baseUrl: process.env.COOP_URL ?? 'http://localhost:8080',
      email: process.env.COOP_ADMIN_EMAIL,
      password: process.env.COOP_ADMIN_PASSWORD,
    });
  }

  async pendingJobsForItem(itemId, typeId) {
    const d = await this.gql(
      `query($itemId: ID!, $typeId: ID!) { getExistingJobsForItem(itemId: $itemId, itemTypeId: $typeId) { queueId job { id payload { ${ITEM_FIELDS} } } } }`,
      { itemId, typeId },
    );
    return d.getExistingJobsForItem;
  }

  async dequeue(queueId) {
    const d = await this.gql(
      `mutation($q: ID!) { dequeueManualReviewJob(queueId: $q) { ... on DequeueManualReviewJobSuccessResponse { lockToken numPendingJobs job { id payload { ${ITEM_FIELDS} } } } } }`,
      { q: queueId },
    );
    return d.dequeueManualReviewJob;
  }

  async release(queueId, jobId, lockToken) {
    await this.gql(`mutation($i: ReleaseJobLockInput!) { releaseJobLock(input: $i) }`, {
      i: { queueId, jobId, lockToken },
    });
  }

  /**
   * Wait until Coop has a job for the item (report enqueue is async), then
   * lock it. `match(payload)` picks the right job (e.g. a specific appealId).
   */
  async lockJobFor({ queueId, match, item, timeoutMs = 30_000 }) {
    if (!this.user) await this.login();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // A job this user already holds (e.g. from an aborted earlier run) is
      // not handed out again by dequeue for 10 minutes. Coop's convention is
      // lockToken === reviewer's user id, so we can reopen it directly.
      if (item) {
        const existing = (await this.pendingJobsForItem(item.id, item.typeId)).find(
          (j) => j.queueId === queueId && match(j.job.payload),
        );
        if (!existing) {
          await new Promise((res) => setTimeout(res, 1000));
          continue;
        }
      }
      const held = [];
      try {
        for (let i = 0; i < 200; i++) {
          const r = await this.dequeue(queueId);
          if (!r) break; // queue empty (or everything left is locked)
          if (match(r.job.payload)) return { queueId, jobId: r.job.id, lockToken: r.lockToken };
          held.push(r);
        }
      } finally {
        for (const r of held) await this.release(queueId, r.job.id, r.lockToken).catch(() => {});
      }
      if (item) {
        const mine = (await this.pendingJobsForItem(item.id, item.typeId)).find(
          (j) => j.queueId === queueId && match(j.job.payload),
        );
        if (mine) return { queueId, jobId: mine.job.id, lockToken: this.user.id };
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
    throw new Error(`No job matching in queue ${queueId} within ${timeoutMs}ms`);
  }

  async clearQueue(queueId) {
    await this.gql(`mutation($q: ID!) { deleteAllJobsFromQueue(queueId: $q) { __typename } }`, { q: queueId });
  }
}
