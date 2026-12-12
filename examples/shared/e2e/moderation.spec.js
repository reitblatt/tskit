// Moderator decisions on image posts, made in Coop's real review console, flow back to the app.
import { expect, test } from '@playwright/test';

import {
  appealFromMyPosts,
  consolePage,
  createPost,
  debugItem,
  expectMyStatus,
  expectNotificationKind,
  expectWebhook,
  images,
  mod,
  newUser,
  post,
  runId,
} from './helpers.js';

test.beforeEach(async () => {
  await mod.resetQueues();
});

test('graylist match is held pre-publish; moderator "Ignore" in Coop publishes it', async ({ browser, request }) => {
  const { page } = await newUser(browser, 'gray');
  const id = await createPost(page, { title: 'Harmless', body: `harmless ${runId()}`, image: images.needsReview() });
  await expect(page.getByTestId('flash')).toHaveText('Your post is being reviewed and is only visible to you for now.');
  await expectMyStatus(page, id, 'held', 1_000);
  await expectNotificationKind(page, id, 'gate:hold', 1_000);

  const job = await mod.waitForJob(post(id), { timeoutMs: 90_000 });
  expect(job.queueId).toBe(mod.queueId('reports'));

  const console = await consolePage(browser);
  await mod.decide(post(id), 'dismiss', { via: 'console', page: console });

  await expectWebhook(request, post(id), { kind: 'dismiss', outcome: /lifted \d hold/ });
  await expectMyStatus(page, id, 'published');
  await expectNotificationKind(page, id, 'released');
});

test('moderator "remove and ban" adds the image to the HMA bank; re-uploads are then blocked; an accepted appeal un-banks it', async ({ browser, request }) => {
  test.setTimeout(8 * 60_000);
  const tag = runId();
  const { page } = await newUser(browser, 'ban');
  // A unique image, held by the text rule so it lands in review.
  const id = await createPost(page, { title: 'Giveaway', body: `cash app me ${tag}`, image: images.unique(tag) });
  await expectMyStatus(page, id, 'held');

  await mod.waitForJob(post(id), { timeoutMs: 90_000 });
  const console = await consolePage(browser);
  await mod.decide(post(id), 'ban', { via: 'console', page: console, policy: 'prohibited' });

  await expectWebhook(request, post(id), { kind: 'action:ban', outcome: 'applied ban; banked in knownBad' });
  await expectMyStatus(page, id, 'removed');

  // Someone else posts an altered copy (no flagged text this time). HMA only indexes new bank
  // content on its periodic rebuild (~2-3 min).
  const altered = await images.uniqueAltered(tag);
  const started = Date.now();
  await mod.waitForBankIndex('knownBad', altered.buffer, { timeoutMs: 6 * 60_000 });
  test.info().annotations.push({ type: 'bank-propagation-ms', description: String(Date.now() - started) });
  const other = await newUser(browser, 'reuploader');
  const blockedId = await createPost(other.page, { title: 'Found', body: 'look what I found', image: altered });
  await expectMyStatus(other.page, blockedId, 'blocked', 1_000);
  await expectNotificationKind(other.page, blockedId, 'gate:block', 1_000);

  // The author appeals the ban and the moderator accepts: the post is restored and its image is
  // taken out of the HMA bank again (which also keeps the bank clean).
  const { banked } = await debugItem(request, post(id));
  expect(banked).toEqual([{ bank: 'knownBad', contentId: expect.any(Number), reversed: false }]);
  await appealFromMyPosts(page, id, 'It is my own photo');
  await mod.decideAppeal(post(id), 'accept', { timeoutMs: 90_000 });
  await expectWebhook(request, post(id), { kind: 'appeal', outcome: 'appeal accepted; reversed; removed from knownBad' });
  await expectMyStatus(page, id, 'published');
  const content = await fetch(`${mod.config.hma.url}/c/bank/${mod.state.banks.knownBad.hmaName}/content/${banked[0].contentId}`);
  expect(content.status).toBe(404);
});
