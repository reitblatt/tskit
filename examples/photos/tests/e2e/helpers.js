import { expect } from '@playwright/test';
import crypto from 'node:crypto';
import { renderPattern, alter, toPng, toJpeg } from '../../scripts/images.js';
import { CoopGraphql } from '../../src/ts/coopGraphql.js';
import { env, loadCoopConfig } from '../../src/config.js';

export const E = env();
export const cfg = loadCoopConfig();
export const runId = () => crypto.randomBytes(4).toString('hex');
export const gql = new CoopGraphql({ baseUrl: E.coopUrl, email: E.coopAdminEmail, password: E.coopAdminPassword });

// ---------------------------------------------------------------- images
const seeds = { knownBad: 'photos-example/known-bad/1', needsReview: 'photos-example/needs-review/1' };
export const images = {
  unique: (tag = runId()) => ({ name: `${tag}.png`, mimeType: 'image/png', buffer: toPng(renderPattern(`unique/${tag}`)) }),
  uniqueAltered: (tag) => ({ name: `${tag}-alt.jpg`, mimeType: 'image/jpeg', buffer: toJpeg(alter(renderPattern(`unique/${tag}`), 7)) }),
  knownBad: () => ({ name: 'kb.png', mimeType: 'image/png', buffer: toPng(renderPattern(seeds.knownBad)) }),
  knownBadAltered: () => ({ name: 'kb-alt.jpg', mimeType: 'image/jpeg', buffer: toJpeg(alter(renderPattern(seeds.knownBad), 3)) }),
  needsReview: () => ({ name: 'nr.png', mimeType: 'image/png', buffer: toPng(renderPattern(seeds.needsReview)) }),
};

// ---------------------------------------------------------------- app (as an end user)
export async function signup(page, prefix = 'user') {
  const username = `${prefix}_${runId()}`;
  await page.goto('/signup');
  await page.fill('input[name=username]', username);
  await page.fill('input[name=password]', 'pw-' + username);
  await page.click('button:has-text("Sign up")');
  await expect(page.getByTestId('whoami')).toContainText(username);
  return username;
}

/** Uploads through the real form; returns the new photo id. */
export async function upload(page, file, caption = '') {
  await page.goto('/upload');
  await page.setInputFiles('input[name=image]', file);
  await page.fill('textarea[name=caption]', caption);
  await page.click('[data-testid=upload-submit]');
  await page.waitForURL(/\/me/);
  return page.getByTestId('my-photo').first().getAttribute('data-photo-id');
}

export async function expectMyStatus(page, photoId, status, timeout = 60_000) {
  await expect(async () => {
    await page.goto('/me');
    await expect(page.locator(`[data-testid=my-photo][data-photo-id="${photoId}"]`)).toHaveAttribute('data-status', status, { timeout: 1000 });
  }).toPass({ timeout, intervals: [1000, 2000] });
}

export async function expectNotification(page, photoId, kind, timeout = 30_000) {
  await expect(async () => {
    await page.goto('/notifications');
    await expect(page.locator(`[data-testid=notification][data-kind="${kind}"][data-photo-id="${photoId}"]`)).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout });
}

/** The app's record of webhooks/decisions for a photo (debug endpoint). */
export async function photoEvents(request, photoId) {
  const r = await request.get(`/debug/photos/${photoId}`);
  return (await r.json()).events;
}

export async function expectEvent(request, photoId, match, timeout = 60_000) {
  await expect(async () => {
    const events = await photoEvents(request, photoId);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining(match)]));
  }).toPass({ timeout, intervals: [1000, 2000] });
}

// ---------------------------------------------------------------- Coop (as a moderator)

/** Wait until Coop has created a review job for the item (rules/reports are async). */
export async function waitForCoopJob(itemId, typeId = cfg.itemTypes.photo, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const { getExistingJobsForItem: jobs } = await gql.request(
      `query($i: ID!, $t: ID!) { getExistingJobsForItem(itemId: $i, itemTypeId: $t) { queueId job { id } } }`,
      { i: itemId, t: typeId },
    );
    if (jobs.length) return jobs[0];
    if (Date.now() > deadline) throw new Error(`no Coop review job for ${itemId}`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

export async function coopLogin(page) {
  await page.goto(`${E.coopUiUrl}/login`);
  await page.locator('input').first().fill(E.coopAdminEmail);
  await page.locator('input[type=password]').fill(E.coopAdminPassword);
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/dashboard/);
}

/**
 * Opens Coop's review console on `queueId` and skips other jobs until the one about `itemId`
 * is shown. The console only serves "the next job", so there is no deep link to a given job.
 */
export async function openReviewJob(page, queueId, itemId, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    await page.goto(`${E.coopUiUrl}/dashboard/manual_review/queues/review/${queueId}`);
    // Either a job (has a Submit button) or an empty queue.
    await page.locator('button:has-text("Submit"), text=/no (more )?jobs/i').first().waitFor({ timeout: 30_000 }).catch(() => {});
    if (await page.getByText(`ID: ${itemId}`).first().isVisible().catch(() => false)) return;
    const skip = page.getByRole('button', { name: /Skip/ });
    if (await skip.isVisible().catch(() => false)) await skip.click();
    if (Date.now() > deadline) throw new Error(`job for ${itemId} never showed up in the review console`);
    await page.waitForTimeout(1500);
  }
}

/** Picks a decision (e.g. "Remove photo", "Ignore"), optionally a policy, and submits. */
export async function decide(page, decision, { policy, reason } = {}) {
  await page.getByText(decision, { exact: true }).last().click();
  if (policy) {
    await page.getByText('Select policy').click();
    await page.locator('.ant-select-dropdown').getByText(policy, { exact: true }).click();
  }
  if (reason) await page.getByPlaceholder('Reason for decision').fill(reason);
  await page.getByRole('button', { name: 'Submit' }).click();
}
