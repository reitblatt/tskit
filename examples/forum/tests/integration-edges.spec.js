// Edge cases of the Coop integration: proactive rules, webhook verification
// and replay, duplicate reports, and content changing after a report.
import { expect, test } from '@playwright/test';

import { createPost, debugState, expectNotification, expectReportStatus, newForumUser, submitReport, uniq } from './helpers/forum.js';
import { consolePage, mod } from './helpers/moderator.js';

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

test('webhooks: unsigned or forged requests are rejected', async ({ browser, request }) => {
  const author = await newForumUser(browser, 'victim');
  const postId = await createPost(author.page, { title: 'Innocent', body: 'Nothing to see here' });

  const forged = JSON.stringify({ item: mod.coopItem({ entity: 'post', id: postId }), action: { id: mod.state.actions.remove }, policies: [] });
  const noSig = await request.post('/tskit/webhook', { data: forged, headers: { 'content-type': 'application/json' } });
  expect(noSig.status()).toBe(401);
  const badSig = await request.post('/tskit/webhook', {
    data: forged,
    headers: { 'content-type': 'application/json', 'coop-signature': Buffer.from('nope').toString('base64') },
  });
  expect(badSig.status()).toBe(401);
  await author.page.goto(`/posts/${postId}`);
  await expect(author.page.getByTestId('post-body')).toBeVisible();
});

test('webhooks: a replayed signed decision is a duplicate, and cannot re-apply it after an accepted appeal', async ({ browser, request }) => {
  const author = await newForumUser(browser, 'replayed');
  const reader = await newForumUser(browser, 'reader');
  const postId = await createPost(author.page, { title: `Giveaway ${uniq('')}`, body: 'Claim yours at free-crypto-giveaway dot example' });
  const post = { entity: 'post', id: postId };

  // Coop's rule removes it, which gives this test its own genuine signed webhook to replay.
  const removed = async () => {
    await reader.page.goto(`/posts/${postId}`);
    await expect(reader.page.getByTestId('post-removed')).toBeVisible({ timeout: 1000 });
  };
  await expect(removed).toPass({ timeout: 45_000 });
  // The post shows removed once the effect ran; the delivery's outcome is recorded after that.
  const recorded = async () =>
    (await debugState(request)).webhooks.find((w) => w.ref === `post:${postId}` && w.kind === 'action:remove' && w.outcome === 'applied remove');
  await expect.poll(async () => (await recorded())?.signature, { timeout: 5_000 }).toBeTruthy();
  const genuine = await recorded();
  // Coop's signature has no timestamp or nonce, so the stored request still verifies.
  const replay = () =>
    request.post('/tskit/webhook', { data: genuine.body, headers: { 'content-type': 'application/json', 'coop-signature': genuine.signature } });

  const duplicate = await replay();
  expect(duplicate.status()).toBe(200);
  expect(await duplicate.json()).toMatchObject({ duplicate: true, outcome: 'duplicate: already applied remove' });

  // The author appeals and a moderator overturns the removal.
  const res = await author.page.request.get('/tskit/api/me/enforcements');
  const enforcement = (await res.json()).enforcements.find((e) => e.ref === `post:${postId}` && e.effect === 'remove');
  expect((await author.page.request.post('/tskit/api/appeals', { data: { enforcement: enforcement.id, reason: 'It was a joke' } })).status()).toBe(201);
  await mod.decideAppeal(post, 'accept', { timeoutMs: 90_000 });
  await expectNotification(author.page, 'Your appeal was accepted');

  // Replaying the original removal now (it would verify at any time) must not take the post down again.
  const late = await replay();
  expect(late.status()).toBe(200);
  expect(await late.json()).toMatchObject({ outcome: 'ignored: this decision was reversed' });
  await reader.page.goto(`/posts/${postId}`);
  await expect(reader.page.getByTestId('post-body')).toBeVisible();
});

test('two reporters: one moderator decision on the post resolves both reports', async ({ browser }) => {
  const author = await newForumUser(browser, 'ranter');
  const r1 = await newForumUser(browser, 'r1');
  const r2 = await newForumUser(browser, 'r2');
  const postId = await createPost(author.page, { title: `Rant ${uniq('')}`, body: 'Everyone from that town is subhuman' });
  for (const [r, reason] of [
    [r1, 'Hate speech'],
    [r2, 'Harassment'],
  ]) {
    await r.page.goto(`/posts/${postId}`);
    await submitReport(r.page, `post:${postId}`, { reason });
  }

  // Coop accepted both reports...
  for (const r of [r1, r2]) {
    const status = async () => (await (await r.page.request.get('/tskit/api/me/reports')).json()).reports.find((x) => x.target === `post:${postId}`)?.status;
    await expect.poll(status, { timeout: 30_000 }).toBe('submitted');
  }
  // ...and the post is in review. Coop can drop a report that races another on the same item
  // from the item's job (upstream-issues R07), so only one report is certain to show there.
  const post = { entity: 'post', id: postId };
  const reportsInCoop = async () => (await mod.jobsFor(post)).flatMap((j) => j.job.payload.reportHistory ?? []).length;
  await expect.poll(reportsInCoop, { timeout: 30_000 }).toBeGreaterThan(0);

  // tskit resolves every accepted report on the post when a moderator decides about it.
  const page = await consolePage(browser);
  await mod.open(page, post);
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Hate speech', reason: 'Dehumanizing' });

  await expectNotification(r1.page, 'took action for violating Hate speech');
  await expectNotification(r2.page, 'took action for violating Hate speech');
  await expectReportStatus(r1.page, `post:${postId}`, 'Action taken');
  await expectReportStatus(r2.page, `post:${postId}`, 'Action taken');
});

test('author edits a reported post: moderator reviews the reported version; removal still applies', async ({ browser }) => {
  const author = await newForumUser(browser, 'editor');
  const reporter = await newForumUser(browser, 'watcher');
  const original = `Send me your password ${uniq('')}`;
  const postId = await createPost(author.page, { title: 'Account help', body: original });
  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Other', details: 'Phishing' });

  const post = { entity: 'post', id: postId };
  await expect.poll(async () => (await mod.jobsFor(post)).length, { timeout: 30_000 }).toBe(1);

  // The author quietly edits the post after being reported (re-submitted to Coop via /items/async).
  const edited = 'Never mind, all good';
  await author.page.goto(`/posts/${postId}/edit`);
  await author.page.getByLabel('Body').fill(edited);
  await author.page.getByRole('button', { name: 'Save' }).click();
  await expect(author.page.getByTestId('post-body')).toHaveText(edited);

  const page = await consolePage(browser);
  // The edit reaches Coop asynchronously (queue, then Coop's item worker): reopen until it shows.
  await expect(async () => {
    await mod.open(page, post);
    // Coop's job keeps the snapshot sent with the report...
    await expect(page.getByText(original).first()).toBeVisible({ timeout: 2000 });
    // ...while "Additional Items From This User" shows the latest version we
    // re-submitted via /items/async, so the reviewer can see both.
    const text = await page.locator('body').innerText();
    expect(text.indexOf('Reported Post')).toBeLessThan(text.indexOf(original));
    expect(text.indexOf('Additional Items From This User')).toBeGreaterThan(-1);
    expect(text.indexOf('Additional Items From This User')).toBeLessThan(text.indexOf(edited));
  }).toPass({ timeout: 30_000 });
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Other', reason: 'Phishing attempt' });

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
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Harassment', details: 'Doxxing' });
  const post = { entity: 'post', id: postId };
  await expect.poll(async () => (await mod.jobsFor(post)).length, { timeout: 30_000 }).toBe(1);

  await author.page.goto(`/posts/${postId}`);
  await author.page.getByRole('button', { name: 'Delete' }).click();
  await expect(author.page.getByTestId('flash')).toHaveText('Post deleted');

  const page = await consolePage(browser);
  await mod.open(page, post);
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Harassment', reason: 'Doxxing' });

  await expectNotification(reporter.page, 'took action for violating Harassment');
  // The author still learns about the decision (it may count as a strike).
  await expectNotification(author.page, 'removed your post');
});
