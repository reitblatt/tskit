// Moderator decisions made in Coop's real review console (localhost:3000) flow back to the app.
import { test, expect } from '@playwright/test';
import {
  cfg, signup, upload, images, expectMyStatus, expectNotification, expectEvent, runId,
  waitForCoopJob, coopLogin, openReviewJob, decide, clearQueues,
} from './helpers.js';

test.beforeEach(async () => {
  await clearQueues();
});

test('graylist match is held pre-publish; moderator "Ignore" in Coop restores it', async ({ page, browser, request }) => {
  await signup(page, 'gray');
  const id = await upload(page, images.needsReview(), `harmless ${runId()}`);
  await expectMyStatus(page, id, 'held', 1_000);
  await expectNotification(page, id, 'held', 1_000);

  const job = await waitForCoopJob(id);
  expect(job.queueId).toBe(cfg.queues.review);

  const mod = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  await coopLogin(mod);
  await openReviewJob(mod, cfg.queues.review, id);
  await decide(mod, 'Ignore');
  await mod.close();

  await expectEvent(request, id, { source: 'coop-ignore', outcome: 'applied' });
  await expectMyStatus(page, id, 'published');
  await expectNotification(page, id, 'published');
});

test('caption rule -> moderator removes in Coop -> uploader appeals -> moderator accepts -> restored', async ({ page, browser, request }) => {
  await signup(page, 'appeal');
  const id = await upload(page, images.unique(), `selling prints, dm for prices ${runId()}`);
  await expectMyStatus(page, id, 'held'); // Coop rule -> "Hold photo for review" webhook

  await waitForCoopJob(id);
  const mod = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  await coopLogin(mod);
  await openReviewJob(mod, cfg.queues.review, id);
  await decide(mod, 'Remove photo', { policy: 'Spam and scams', reason: 'solicitation' });

  await expectEvent(request, id, { source: 'coop-action', effect: 'remove', outcome: 'applied' });
  await expectMyStatus(page, id, 'removed');
  await expectNotification(page, id, 'removed');

  // Uploader appeals from "My photos" -> Coop appeal API -> appeals queue.
  await page.goto('/me');
  const card = page.locator(`[data-testid=my-photo][data-photo-id="${id}"]`);
  await card.locator('input[name=reason]').fill('It is my own artwork, not spam');
  await card.getByTestId('appeal-submit').click();
  await expect(page.locator(`[data-testid=my-photo][data-photo-id="${id}"] [data-testid=appeal-status]`)).toContainText('pending');

  await waitForCoopJob(id);
  await openReviewJob(mod, cfg.queues.appeals, id);
  await decide(mod, /accept/i);
  await mod.close();

  await expectEvent(request, id, { source: 'coop-appeal', effect: 'ACCEPT' });
  await expectMyStatus(page, id, 'published');
  await expectNotification(page, id, 'appeal-accepted');
});

test('race: uploader deletes a held photo before the moderator decides; the decision is a no-op', async ({ page, browser, request }) => {
  await signup(page, 'race');
  const id = await upload(page, images.unique(), `cash app me ${runId()}`);
  await expectMyStatus(page, id, 'held');
  await waitForCoopJob(id);

  await page.goto('/me');
  await page.locator(`[data-testid=my-photo][data-photo-id="${id}"] [data-testid=delete]`).click();
  await expect(page.locator(`[data-testid=my-photo][data-photo-id="${id}"]`)).toHaveCount(0);

  const mod = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  await coopLogin(mod);
  await openReviewJob(mod, cfg.queues.review, id); // job still there; its image URL now 404s
  await decide(mod, 'Remove photo', { policy: 'Spam and scams' });
  await mod.close();

  await expectEvent(request, id, { source: 'coop-action', effect: 'remove', outcome: 'noop:deleted-by-owner' });
});

test('user report -> moderator removes and suspends the uploader in Coop', async ({ page, browser, request }) => {
  await signup(page, 'reported');
  const id = await upload(page, images.unique(), `nice view ${runId()}`);
  await expectMyStatus(page, id, 'published', 5_000);

  // A different user reports it through the app -> Coop report API.
  const reporterCtx = await browser.newContext();
  const reporter = await reporterCtx.newPage();
  await signup(reporter, 'reporter');
  await reporter.goto(`/p/${id}`);
  await reporter.locator('input[name=reason]').fill('this is stolen from my portfolio');
  await reporter.getByTestId('report-submit').click();
  await expect(reporter.getByTestId('flash')).toContainText('moderators');
  await reporterCtx.close();

  await waitForCoopJob(id);
  const mod = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  await coopLogin(mod);
  await openReviewJob(mod, cfg.queues.review, id);
  await decide(mod, ['Remove photo', 'Suspend uploader'], { policy: 'Prohibited imagery' });
  await mod.close();

  await expectEvent(request, id, { source: 'coop-action', effect: 'remove', outcome: 'applied' });
  await expectEvent(request, id, { source: 'coop-action', effect: 'suspendUploader', outcome: 'applied' });
  await expectMyStatus(page, id, 'removed');
  await expectNotification(page, null, 'suspended');
  await page.goto('/upload');
  await expect(page.getByTestId('upload-suspended')).toBeVisible();
});

test('moderator "remove and ban" adds the image to the HMA bank; re-uploads are then blocked', async ({ page, browser, request }) => {
  test.setTimeout(8 * 60_000);
  const tag = runId();
  await signup(page, 'ban');
  // Unique image, held via the caption rule so it lands in review.
  const id = await upload(page, images.unique(tag), `free crypto giveaway ${tag}`);
  await expectMyStatus(page, id, 'held');

  await waitForCoopJob(id);
  const mod = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  await coopLogin(mod);
  await openReviewJob(mod, cfg.queues.review, id);
  await decide(mod, 'Remove photo and ban image', { policy: 'Prohibited imagery' });
  await mod.close();

  await expectEvent(request, id, { source: 'coop-action', effect: 'removeAndBan', outcome: 'applied; bank:applied' });
  await expectMyStatus(page, id, 'removed');

  // Someone else re-uploads an altered copy (no scam caption this time). HMA only indexes new bank
  // content on its periodic rebuild (~2-3 min), so retry until the block takes effect.
  const other = await (await browser.newContext()).newPage();
  await signup(other, 'reuploader');
  const started = Date.now();
  let blockedId;
  await expect(async () => {
    const rid = await upload(other, images.uniqueAltered(tag), 'look what I found');
    const status = await other.locator(`[data-testid=my-photo][data-photo-id="${rid}"]`).getAttribute('data-status');
    expect(status).toBe('blocked');
    blockedId = rid;
  }).toPass({ timeout: 6 * 60_000, intervals: [15_000] });
  test.info().annotations.push({ type: 'bank-propagation-ms', description: String(Date.now() - started) });
  await expectNotification(other, blockedId, 'blocked', 1_000);
});
