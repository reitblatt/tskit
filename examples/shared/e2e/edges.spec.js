// Edge cases of the Coop integration: proactive rules, webhook verification and replay, duplicate
// reports, content changing or disappearing after a report, and writes to the API not typed JSON.
import { expect, test } from '@playwright/test';

import {
  addComment,
  comment,
  consolePage,
  createPost,
  debugItem,
  expectNotification,
  expectPostShows,
  expectReportStatus,
  expectWebhook,
  images,
  mod,
  newUser,
  post,
  submitReport,
  uniq,
} from './helpers.js';

test('proactive: a post matching a Coop rule is removed automatically (no human)', async ({ browser }) => {
  const scammer = await newUser(browser, 'scammer');
  const reader = await newUser(browser, 'reader');
  const title = `Giveaway ${uniq('')}`;
  const postId = await createPost(scammer.page, { title, body: 'Claim yours at free-crypto-giveaway dot example' });

  // Item sync -> Coop rule engine (worker) -> "Remove content" webhook.
  await expectPostShows(reader.page, postId, 'post-removed', 45_000);
  await expectNotification(scammer.page, `Our automated filters removed your post "${title}" for violating Spam`);
});

test('webhooks: unsigned or forged requests are rejected', async ({ browser, request }) => {
  const author = await newUser(browser, 'victim');
  const postId = await createPost(author.page, { title: 'Innocent', body: 'Nothing to see here' });

  const bodies = [
    JSON.stringify({ item: mod.coopItem(post(postId)), action: { id: mod.state.actions.remove }, policies: [] }),
    // The effect name Coop echoes from the action's callbackUrlBody.
    JSON.stringify({ item: mod.coopItem(post(postId)), action: { id: 'x' }, custom: { tskit: { effect: 'remove' } }, policies: [] }),
  ];
  for (const data of bodies) {
    const noSig = await request.post('/tskit/webhook', { data, headers: { 'content-type': 'application/json' } });
    expect(noSig.status()).toBe(401);
    const badSig = await request.post('/tskit/webhook', {
      data,
      headers: { 'content-type': 'application/json', 'coop-signature': Buffer.from('nope').toString('base64') },
    });
    expect(badSig.status()).toBe(401);
  }
  await author.page.goto(`/posts/${postId}`);
  await expect(author.page.getByTestId('post-body')).toBeVisible();
  expect((await debugItem(request, post(postId))).webhooks).toEqual([]);
});

test('webhooks: a replayed signed decision is a duplicate, and cannot re-apply it after an accepted appeal', async ({ browser, request }) => {
  const author = await newUser(browser, 'replayed');
  const reader = await newUser(browser, 'reader');
  const postId = await createPost(author.page, { title: `Giveaway ${uniq('')}`, body: 'Claim yours at free-crypto-giveaway dot example' });

  // Coop's rule removes it, which gives this test its own genuine signed webhook to replay.
  await expectPostShows(reader.page, postId, 'post-removed', 45_000);
  // The post shows removed once the effect ran; the delivery's outcome is recorded after that.
  const recorded = async () => (await debugItem(request, post(postId))).webhooks.find((w) => w.kind === 'action:remove' && w.outcome === 'applied remove');
  await expect.poll(async () => (await recorded())?.signature, { timeout: 5_000 }).toBeTruthy();
  const genuine = await recorded();
  // Coop's signature has no timestamp or nonce, so the stored request still verifies.
  const replay = () => request.post('/tskit/webhook', { data: genuine.body, headers: { 'content-type': 'application/json', 'coop-signature': genuine.signature } });

  const duplicate = await replay();
  expect(duplicate.status()).toBe(200);
  expect(await duplicate.json()).toMatchObject({ duplicate: true, outcome: 'duplicate: already applied remove' });

  // The author appeals and a moderator overturns the removal.
  const res = await author.page.request.get('/tskit/api/me/enforcements');
  const enforcement = (await res.json()).enforcements.find((e) => e.ref === `post:${postId}` && e.effect === 'remove');
  expect((await author.page.request.post('/tskit/api/appeals', { data: { enforcement: enforcement.id, reason: 'It was a joke' } })).status()).toBe(201);
  await mod.decideAppeal(post(postId), 'accept', { timeoutMs: 90_000 });
  await expectNotification(author.page, 'Your appeal was accepted');

  // Replaying the original removal now (it would verify at any time) must not take the post down again.
  const late = await replay();
  expect(late.status()).toBe(200);
  expect(await late.json()).toMatchObject({ outcome: 'ignored: this decision was reversed' });
  await reader.page.goto(`/posts/${postId}`);
  await expect(reader.page.getByTestId('post-body')).toBeVisible();
});

test('two reporters: one moderator decision on the post resolves both reports', async ({ browser }) => {
  const author = await newUser(browser, 'ranter');
  const r1 = await newUser(browser, 'r1');
  const r2 = await newUser(browser, 'r2');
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
  // from the item's job (docs/upstream-issues/R07), so only one report is certain to show there.
  const reportsInCoop = async () => (await mod.jobsFor(post(postId))).flatMap((j) => j.job.payload.reportHistory ?? []).length;
  await expect.poll(reportsInCoop, { timeout: 30_000 }).toBeGreaterThan(0);

  // tskit resolves every accepted report on the post when a moderator decides about it.
  const page = await consolePage(browser);
  await mod.open(page, post(postId));
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Hate speech', reason: 'Dehumanizing' });

  await expectNotification(r1.page, 'took action for violating Hate speech');
  await expectNotification(r2.page, 'took action for violating Hate speech');
  await expectReportStatus(r1.page, `post:${postId}`, 'Action taken');
  await expectReportStatus(r2.page, `post:${postId}`, 'Action taken');
});

test('author edits a reported post: moderator reviews the reported version; removal still applies', async ({ browser }) => {
  const author = await newUser(browser, 'editor');
  const reporter = await newUser(browser, 'watcher');
  const original = `Send me your password ${uniq('')}`;
  const postId = await createPost(author.page, { title: 'Account help', body: original });
  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Other', details: 'Phishing' });

  await expect.poll(async () => (await mod.jobsFor(post(postId))).length, { timeout: 30_000 }).toBe(1);

  // The author quietly edits the post after being reported (sent to Coop again).
  const edited = 'Never mind, all good';
  await author.page.goto(`/posts/${postId}/edit`);
  await author.page.getByLabel('Body').fill(edited);
  await author.page.getByRole('button', { name: 'Save' }).click();
  await expect(author.page.getByTestId('post-body')).toHaveText(edited);

  const page = await consolePage(browser);
  // The edit reaches Coop asynchronously (sync, then Coop's item worker): reopen until it shows.
  await expect(async () => {
    await mod.open(page, post(postId));
    // Coop's job keeps the snapshot sent with the report...
    await expect(page.getByText(original).first()).toBeVisible({ timeout: 2000 });
    // ...while "Additional Items From This User" shows the latest version, so the reviewer sees both.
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
  const author = await newUser(browser, 'deleter');
  const reporter = await newUser(browser, 'snitch');
  const title = `Oops ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'Here is my ex’s home address: 1 Main St' });
  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Harassment', details: 'Doxxing' });
  await expect.poll(async () => (await mod.jobsFor(post(postId))).length, { timeout: 30_000 }).toBe(1);

  await author.page.goto(`/posts/${postId}`);
  await author.page.getByTestId('post').getByRole('button', { name: 'Delete' }).click();
  await expect(author.page.getByTestId('flash')).toHaveText('Post deleted');

  const page = await consolePage(browser);
  await mod.open(page, post(postId));
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Harassment', reason: 'Doxxing' });

  await expectNotification(reporter.page, 'took action for violating Harassment');
  // The author still learns about the decision (it counts as a strike).
  await expectNotification(author.page, 'removed your post');
  await author.page.goto(`/posts/${postId}`);
  await expect(author.page.getByTestId('post-deleted')).toBeVisible();
});

test('race: author deletes a reported comment before the moderator decides; the decision is a no-op', async ({ browser, request }) => {
  const op = await newUser(browser, 'op');
  const author = await newUser(browser, 'racer');
  const reporter = await newUser(browser, 'reporter');
  const postId = await createPost(op.page, { title: 'Weekend plans', body: 'Anything fun?' });
  const body = `cash app me for tickets ${uniq('')}`;
  const commentId = await addComment(author.page, postId, body);
  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `comment:${commentId}`, { reason: 'Spam' });
  await mod.waitForJob(comment(commentId), { timeoutMs: 90_000 });

  await author.page.goto(`/posts/${postId}`);
  await author.page.getByTestId('comment').filter({ hasText: body }).getByRole('button', { name: 'Delete' }).click();
  await expect(author.page.getByTestId('flash')).toHaveText('Comment deleted');
  await expect(author.page.getByTestId('comment').filter({ hasText: body })).toHaveCount(0);

  // The job is still in Coop; the decision arrives about a comment that no longer exists.
  const page = await consolePage(browser);
  await mod.decide(comment(commentId), 'remove', { via: 'console', page, policy: 'spam' });

  await expectWebhook(request, comment(commentId), { kind: 'action:remove', outcome: 'ignored: deleted by its owner' });
  const debug = await debugItem(request, comment(commentId));
  expect(debug.status).toBe('deleted');
  expect(debug.ledger.enforcements).toEqual([]);
});

test('api: a write not typed JSON is a 415, so a cross-site request cannot mark notifications read', async ({ browser, baseURL }) => {
  const { page } = await newUser(browser, 'csrf');
  // The upload gate blocks a known-bad image and notifies its author at once.
  await createPost(page, { title: 'Picture', body: 'just a picture', image: images.knownBad() });
  const unread = async () => (await (await page.request.get('/tskit/api/me/notifications')).json()).unread;
  const before = await unread();
  expect(before).toBeGreaterThan(0);

  // What a form, a no-cors fetch or navigator.sendBeacon sends without a CORS preflight. Sent from
  // the app's own origin, so a framework's own check of cross-site forms (SvelteKit's) lets them
  // through, and the refusal is tskit's.
  const url = '/tskit/api/me/notifications/read';
  const headers = { origin: new URL(baseURL).origin };
  for (const [label, send] of [
    ['no body and no content type', () => page.request.post(url, { headers })],
    ['text/plain', () => page.request.post(url, { data: '{}', headers: { ...headers, 'content-type': 'text/plain' } })],
    ['a form', () => page.request.post(url, { form: { a: '1' }, headers })],
  ]) {
    const res = await send();
    expect(res.status(), label).toBe(415);
    expect(await res.json(), label).toEqual({ error: 'Send JSON: Content-Type application/json' });
  }
  expect(await unread()).toBe(before);

  // What <ts-notifications mark-read> sends.
  const ok = await page.request.post(url, { data: {} });
  expect(ok.status()).toBe(200);
  expect(await unread()).toBe(0);
});
