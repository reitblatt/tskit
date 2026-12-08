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
    await expect(page.locator(`[data-testid=notification][data-kind="${kind}"][data-photo-id="${photoId ?? ''}"]`)).toHaveCount(1, { timeout: 1000 });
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
    // With a job: the URL gains /<jobId>/<lockToken> and a Submit button renders.
    // Without one: the console bounces back to the queue list.
    const gotJob = await page.getByRole('button', { name: 'Submit' }).waitFor({ timeout: 15_000 }).then(() => true, () => false);
    if (gotJob && (await page.getByText(itemId).first().isVisible())) return;
    if (gotJob) {
      // Someone else's job (e.g. left over from another test). Skipping hides it from this
      // reviewer for a while; the suite clears queues before each moderator test, so this is rare.
      await page.getByRole('button', { name: /Skip/ }).click();
    }
    if (Date.now() > deadline) throw new Error(`job for ${itemId} never showed up in the review console`);
    await page.waitForTimeout(2000);
  }
}

/** Deletes every pending job in this org's queues (Coop GraphQL `deleteAllJobsFromQueue`). */
export async function clearQueues() {
  for (const q of Object.values(cfg.queues)) {
    await gql.request(`mutation($q: ID!) { deleteAllJobsFromQueue(queueId: $q) { __typename } }`, { q });
  }
}

/** Picks decision(s) (e.g. "Remove photo", "Ignore"), optionally a policy and reason, and submits. */
export async function decide(page, decision, { policy, reason } = {}) {
  for (const d of Array.isArray(decision) ? decision : [decision]) {
    // The same label also appears in the "Recent actions" table; the decision panel is the
    // right-hand column, so take the right-most visible match.
    const matches = typeof d === 'string' ? page.getByText(d, { exact: true }) : page.getByText(d);
    let best = null;
    for (const el of await matches.all()) {
      const box = await el.boundingBox();
      if (box && (!best || box.x > best.box.x)) best = { el, box };
    }
    if (!best) throw new Error(`decision ${d} not found`);
    await best.el.click();
  }
  if (policy) {
    // Policy picker is an antd TreeSelect.
    await page.locator('.ant-select').filter({ hasText: 'Select policy' }).click();
    await page.locator(`.ant-select-tree [title="${policy}"]`).click();
    await page.keyboard.press('Escape');
  }
  if (reason) await page.getByPlaceholder('Reason for decision').fill(reason);
  await page.getByRole('button', { name: 'Submit' }).click();
  // The console moves on to the next job (or back to the queue list) once the decision is saved.
  await page.waitForURL((u) => !u.href.includes(page.url().split('/review/')[1] ?? '\u0000'), { timeout: 20_000 }).catch(() => {});
}
