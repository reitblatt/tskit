// Moderator decisions made in Coop's real review console (localhost:3000) flow back to the app.
import { test, expect } from '@playwright/test';
import {
  signup, upload, images, myPhoto, expectMyStatus, expectNotification, expectWebhook, runId, photo, mod, consolePage, photoDebug,
} from './helpers.js';

test.beforeEach(async () => {
  await mod.resetQueues();
});

test('graylist match is held pre-publish; moderator "Ignore" in Coop restores it', async ({ page, browser, request }) => {
  await signup(page, 'gray');
  const id = await upload(page, images.needsReview(), `harmless ${runId()}`);
  await expectMyStatus(page, id, 'held', 1_000);
  await expectNotification(page, id, 'gate:hold', 1_000);

  const job = await mod.waitForJob(photo(id), { timeoutMs: 90_000 });
  expect(job.queueId).toBe(mod.queueId('review'));

  const console = await consolePage(browser);
  await mod.decide(photo(id), 'dismiss', { via: 'console', page: console });
  await console.close();

  await expectWebhook(request, id, { kind: 'dismiss', outcome: /lifted \d hold/ });
  await expectMyStatus(page, id, 'published');
  await expectNotification(page, id, 'released');
});

test('caption rule -> moderator removes in Coop -> uploader appeals -> moderator accepts -> restored', async ({ page, browser, request }) => {
  await signup(page, 'appeal');
  const id = await upload(page, images.unique(), `selling prints, dm for prices ${runId()}`);
  await expectMyStatus(page, id, 'held'); // Coop rule -> "Hold photo for review" webhook

  await mod.waitForJob(photo(id), { timeoutMs: 90_000 });
  const console = await consolePage(browser);
  await mod.decide(photo(id), 'remove', { via: 'console', page: console, policy: 'spam', reason: 'solicitation' });

  await expectWebhook(request, id, { kind: 'action:remove', outcome: 'applied remove' });
  await expectMyStatus(page, id, 'removed');
  await expectNotification(page, id, 'remove');

  // Uploader appeals from "My photos" -> Coop appeal API -> appeals queue.
  await page.goto('/me');
  const card = myPhoto(page, id);
  await card.locator('textarea[name=reason]').fill('It is my own artwork, not spam');
  await card.getByRole('button', { name: 'Submit appeal' }).click();
  await expect(card.locator('.ts-appeal-status')).toHaveText(/pending|submitted/);

  await mod.decideAppeal(photo(id), 'accept', { via: 'console', page: console, timeoutMs: 90_000 });
  await console.close();

  await expectWebhook(request, id, { kind: 'appeal', outcome: 'appeal accepted; reversed' });
  await expectMyStatus(page, id, 'published');
  await expectNotification(page, id, 'appeal_accepted');
});

test('race: uploader deletes a held photo before the moderator decides; the decision is a no-op', async ({ page, browser, request }) => {
  await signup(page, 'race');
  const id = await upload(page, images.unique(), `cash app me ${runId()}`);
  await expectMyStatus(page, id, 'held');
  await mod.waitForJob(photo(id), { timeoutMs: 90_000 });

  await page.goto('/me');
  await myPhoto(page, id).getByTestId('delete').click();
  await expect(myPhoto(page, id)).toHaveCount(0);

  const console = await consolePage(browser);
  // The job is still there; its image URL now 404s.
  await mod.decide(photo(id), 'remove', { via: 'console', page: console, policy: 'spam' });
  await console.close();

  await expectWebhook(request, id, { kind: 'action:remove', outcome: 'ignored: deleted by its owner' });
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
  const button = reporter.locator(`ts-report-button[target="photo:${id}"]`);
  await button.getByRole('button', { name: 'Report' }).click();
  const dialog = reporter.getByRole('dialog');
  await dialog.getByLabel('Reason').selectOption({ label: 'Prohibited imagery' });
  await dialog.getByLabel('Details (optional)').fill('this is stolen from my portfolio');
  await dialog.getByRole('button', { name: 'Send report' }).click();
  await expect(button.getByRole('status')).toContainText('moderators');
  await reporterCtx.close();

  await mod.waitForJob(photo(id), { timeoutMs: 90_000 });
  const console = await consolePage(browser);
  await mod.open(console, photo(id));
  await expect(console.getByText('this is stolen from my portfolio')).toBeVisible();
  await mod.submitInConsole(console, { decision: ['Remove photo', 'Suspend uploader'], policy: 'Prohibited imagery' });
  await console.close();

  await expectWebhook(request, id, { kind: 'action:remove', outcome: 'applied remove' });
  await expectWebhook(request, id, { kind: 'action:suspend', outcome: 'applied suspend' });
  await expectMyStatus(page, id, 'removed');
  await expectNotification(page, null, 'suspend');
  await page.goto('/upload');
  await expect(page.getByTestId('upload-suspended')).toBeVisible();
});

test('moderator "remove and ban" adds the image to the HMA bank; re-uploads are then blocked; an accepted appeal un-banks it', async ({ page, browser, request }) => {
  test.setTimeout(8 * 60_000);
  const tag = runId();
  await signup(page, 'ban');
  // Unique image, held via the caption rule so it lands in review.
  const id = await upload(page, images.unique(tag), `free crypto giveaway ${tag}`);
  await expectMyStatus(page, id, 'held');

  await mod.waitForJob(photo(id), { timeoutMs: 90_000 });
  const console = await consolePage(browser);
  await mod.decide(photo(id), 'ban', { via: 'console', page: console, policy: 'prohibited' });
  await console.close();

  await expectWebhook(request, id, { kind: 'action:ban', outcome: 'applied ban; banked in knownBad' });
  await expectMyStatus(page, id, 'removed');

  // Someone else re-uploads an altered copy (no scam caption this time). HMA only indexes new
  // bank content on its periodic rebuild (~2-3 min).
  const altered = images.uniqueAltered(tag);
  const started = Date.now();
  await mod.waitForBankIndex('knownBad', altered.buffer, { timeoutMs: 6 * 60_000 });
  test.info().annotations.push({ type: 'bank-propagation-ms', description: String(Date.now() - started) });
  const other = await (await browser.newContext()).newPage();
  await signup(other, 'reuploader');
  const blockedId = await upload(other, altered, 'look what I found');
  await expectMyStatus(other, blockedId, 'blocked', 1_000);
  await expectNotification(other, blockedId, 'gate:block', 1_000);

  // The uploader appeals the ban and the moderator accepts: the photo is restored and its
  // image is taken out of the HMA bank again (which also keeps the shared bank clean).
  const { banked } = await photoDebug(request, id);
  expect(banked).toEqual([{ bank: 'knownBad', contentId: expect.any(Number), reversed: false }]);
  await page.goto('/me');
  const card = myPhoto(page, id);
  await card.locator('textarea[name=reason]').fill('It is my own photo');
  await card.getByRole('button', { name: 'Submit appeal' }).click();
  await expect(card.locator('.ts-appeal-status')).toHaveText(/pending|submitted/);
  await mod.decideAppeal(photo(id), 'accept', { timeoutMs: 90_000 });
  await expectWebhook(request, id, { kind: 'appeal', outcome: 'appeal accepted; reversed; removed from knownBad' });
  await expectMyStatus(page, id, 'published');
  const content = await fetch(`${mod.config.hma.url}/c/bank/${mod.state.banks.knownBad.hmaName}/content/${banked[0].contentId}`);
  expect(content.status).toBe(404);
});
