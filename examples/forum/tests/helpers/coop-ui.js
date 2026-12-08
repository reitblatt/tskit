// Drives Coop's real review console (http://localhost:3000) as a moderator.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect } from '@playwright/test';

import { CoopModerator } from './coop-moderator.js';

export const COOP_UI = process.env.COOP_UI_URL ?? 'http://localhost:3000';
export const coopConfig = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', '..', '.data', 'coop.json'), 'utf8'));

export async function coopModeratorPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
  const page = await context.newPage();
  await page.goto(`${COOP_UI}/login`);
  await page.locator('input[type=text]').fill(process.env.COOP_ADMIN_EMAIL);
  await page.locator('input[type=password]').fill(process.env.COOP_ADMIN_PASSWORD);
  await page.getByRole('button', { name: /log ?in|sign in/i }).click();
  await page.waitForURL(/\/dashboard/);
  return page;
}

/**
 * Find and lock the job for an item via the API (the UI's "Start reviewing"
 * would hand us the oldest job, not necessarily ours), then open it in the UI.
 */
export async function openJobFor(page, { queue, item, match }) {
  const mod = new CoopModerator();
  const lock = await mod.lockJobFor({
    queueId: coopConfig.queues[queue].id,
    item,
    match: match ?? ((payload) => payload.item?.id === item.id),
  });
  await page.goto(`${COOP_UI}/dashboard/manual_review/queues/review/${lock.queueId}/${encodeURIComponent(lock.jobId)}/${lock.lockToken}`);
  await expect(page.getByTestId('manual-review-decision-action-list')).toBeVisible();
  return lock;
}

/** Pick a decision, optional policy/reason and related-user actions, submit. */
export async function decide(page, { decision, policy, reason, alsoOnAuthor = [] }) {
  await page.getByTestId('manual-review-decision-action-list').getByText(decision, { exact: true }).click();
  for (const action of alsoOnAuthor) await page.getByRole('button', { name: action, exact: true }).click();
  if (policy) {
    const policyPanel = page
      .locator('div.flex.flex-col.mb-4')
      .filter({ has: page.locator('div.text-lg', { hasText: /^Policy$/ }) });
    await policyPanel.locator('.ant-select-selector').click();
    await page.locator('.ant-select-tree-node-content-wrapper', { hasText: policy }).first().click();
  }
  if (reason) await page.getByPlaceholder('Reason for decision').fill(reason);
  const submit = page.getByRole('button', { name: 'Submit' });
  await expect(submit).toBeEnabled();
  const response = page.waitForResponse(
    (r) => r.url().includes('/graphql') && (r.request().postData() ?? '').includes('submitManualReviewDecision'),
  );
  await submit.click();
  const json = await (await response).json();
  const result = json.data?.submitManualReviewDecision;
  expect(result?.success, `Coop rejected the decision: ${JSON.stringify(json)}`).toBe(true);
}
