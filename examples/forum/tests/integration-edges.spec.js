// Edge cases of the Coop integration: proactive rules, webhook verification
// and replay, duplicate reports, and content changing after a report.
import { expect, test } from '@playwright/test';

import { coopConfig, coopModeratorPage, decide, openJobFor } from './helpers/coop-ui.js';
import { CoopModerator } from './helpers/coop-moderator.js';
import { createPost, debugState, expectNotification, expectReportStatus, newForumUser, submitReport, uniq } from './helpers/forum.js';

const T = coopConfig.itemTypes;

test('proactive: a post matching a Coop rule is removed automatically (no human)', async ({ browser }) => {
  const scammer = await newForumUser(browser, 'scammer');
  const reader = await newForumUser(browser, 'reader');
  const title = `Giveaway ${uniq('')}`;
  const postId = await createPost(scammer.page, { title, body: 'Claim yours at free-crypto-giveaway dot example' });

  // POST /items/async -> Coop rule engine (worker) -> "Remove content" webhook.
  await expect(async () => {
    await reader.page.goto(`/posts/${postId}`);
    await expect(reader.page.getByTestId('post-removed')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 45_000 });
  await expectNotification(scammer.page, `Our automated filters removed your post "${title}" for violating Spam`);
});

test('webhooks: unsigned or forged requests are rejected; a replayed signed request is deduped', async ({ browser, request }) => {
  const author = await newForumUser(browser, 'victim');
  const postId = await createPost(author.page, { title: 'Innocent', body: 'Nothing to see here' });

  const forged = JSON.stringify({ item: { id: postId, typeId: T.post }, action: { id: 'x' }, policies: [] });
  const noSig = await request.post('/webhooks/coop/action/remove-content', { data: forged, headers: { 'content-type': 'application/json' } });
  expect(noSig.status()).toBe(401);
  const badSig = await request.post('/webhooks/coop/action/remove-content', {
    data: forged,
    headers: { 'content-type': 'application/json', 'coop-signature': Buffer.from('nope').toString('base64') },
  });
  expect(badSig.status()).toBe(401);
  await author.page.goto(`/posts/${postId}`);
  await expect(author.page.getByTestId('post-body')).toBeVisible();

  // Replay the most recent genuine, signed Coop webhook byte-for-byte. Coop's
  // signature has no timestamp/nonce, so it verifies; only our dedupe window
  // stops it from being applied twice.
  const { webhooks } = await debugState(request);
  const genuine = webhooks.find((w) => w.signature && w.kind.startsWith('action:') && w.outcome);
  test.skip(!genuine, 'needs a prior real webhook in this run (run the whole suite)');
  const replay = await request.post(`/webhooks/coop/${genuine.kind.replace(':', '/')}`, {
    data: genuine.body,
    headers: { 'content-type': 'application/json', 'coop-signature': genuine.signature },
  });
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({ duplicate: true });
});

test('two reporters, one Coop job: one decision resolves both reports', async ({ browser }) => {
  const author = await newForumUser(browser, 'ranter');
  const r1 = await newForumUser(browser, 'r1');
  const r2 = await newForumUser(browser, 'r2');
  const postId = await createPost(author.page, { title: `Rant ${uniq('')}`, body: 'Everyone from that town is subhuman' });
  for (const [r, reason] of [
    [r1, 'Hate speech'],
    [r2, 'Harassment'],
  ]) {
    await r.page.goto(`/posts/${postId}`);
    await r.page.getByTestId('report-post').click();
    await submitReport(r.page, { reason });
  }

  // Wait until both reports are in Coop: the reports merge into one job.
  const mod = new CoopModerator();
  await expect
    .poll(async () => (await mod.pendingJobsForItem(postId, T.post)).length, { timeout: 30_000 })
    .toBe(1);
  const page = await coopModeratorPage(browser);
  await expect(async () => {
    await openJobFor(page, { queue: 'reports', item: { id: postId, typeId: T.post } });
    await expect(page.getByText('This Post has been reported 2 times')).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await decide(page, { decision: 'Remove content', policy: 'Hate speech', reason: 'Dehumanizing' });

  await expectNotification(r1.page, 'took action for violating Hate speech');
  await expectNotification(r2.page, 'took action for violating Hate speech');
  await expectReportStatus(r2.page, postId, 'Action taken');
});

test('author edits a reported post: moderator reviews the reported version; removal still applies', async ({ browser }) => {
  const author = await newForumUser(browser, 'editor');
  const reporter = await newForumUser(browser, 'watcher');
  const original = `Send me your password ${uniq('')}`;
  const postId = await createPost(author.page, { title: 'Account help', body: original });
  await reporter.page.goto(`/posts/${postId}`);
  await reporter.page.getByTestId('report-post').click();
  await submitReport(reporter.page, { reason: 'Other', details: 'Phishing' });

  const mod = new CoopModerator();
  await expect.poll(async () => (await mod.pendingJobsForItem(postId, T.post)).length, { timeout: 30_000 }).toBe(1);

  // The author quietly edits the post after being reported (re-submitted to Coop via /items/async).
  const edited = 'Never mind, all good';
  await author.page.goto(`/posts/${postId}/edit`);
  await author.page.getByLabel('Body').fill(edited);
  await author.page.getByRole('button', { name: 'Save' }).click();
  await expect(author.page.getByTestId('post-body')).toHaveText(edited);

  const page = await coopModeratorPage(browser);
  await openJobFor(page, { queue: 'reports', item: { id: postId, typeId: T.post } });
  // Coop's job keeps the snapshot sent with the report.
  await expect(page.getByText(original).first()).toBeVisible();
  // ...while "Additional Items From This User" shows the latest version we
  // re-submitted via /items/async, so the reviewer can see both.
  const text = await page.locator('body').innerText();
  expect(text.indexOf('Reported Post')).toBeLessThan(text.indexOf(original));
  expect(text.indexOf('Additional Items From This User')).toBeLessThan(text.indexOf(edited));
  await decide(page, { decision: 'Remove content', policy: 'Other', reason: 'Phishing attempt' });

  await expectNotification(reporter.page, 'took action');
  await reporter.page.goto(`/posts/${postId}`);
  await expect(reporter.page.getByTestId('post-removed')).toBeVisible();
});

test('author deletes a reported post before review: decision is still recorded, reporter notified', async ({ browser }) => {
  const author = await newForumUser(browser, 'deleter');
  const reporter = await newForumUser(browser, 'snitch');
  const title = `Oops ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'Here is my ex’s home address: 1 Main St' });
  await reporter.page.goto(`/posts/${postId}`);
  await reporter.page.getByTestId('report-post').click();
  await submitReport(reporter.page, { reason: 'Harassment', details: 'Doxxing' });
  const mod = new CoopModerator();
  await expect.poll(async () => (await mod.pendingJobsForItem(postId, T.post)).length, { timeout: 30_000 }).toBe(1);

  await author.page.goto(`/posts/${postId}`);
  await author.page.getByRole('button', { name: 'Delete' }).click();
  await expect(author.page.getByTestId('flash')).toHaveText('Post deleted');

  const page = await coopModeratorPage(browser);
  await openJobFor(page, { queue: 'reports', item: { id: postId, typeId: T.post } });
  await decide(page, { decision: 'Remove content', policy: 'Harassment', reason: 'Doxxing' });

  await expectNotification(reporter.page, 'took action for violating Harassment');
  // The author still learns about the decision (it may count as a strike).
  await expectNotification(author.page, 'removed your post');
});
