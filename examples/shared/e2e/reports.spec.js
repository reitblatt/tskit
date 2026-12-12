// User reports, end to end against the real services:
//   user reports  ->  Coop review queue  ->  moderator decides in Coop's real review console  ->
//   signed webhook  ->  the app's effect + notifications.
import { expect, test } from '@playwright/test';

import {
  addComment,
  consolePage,
  createPost,
  debugItem,
  expectMyStatus,
  expectNotification,
  expectNotificationKind,
  expectPostShows,
  expectReportStatus,
  expectWebhook,
  images,
  latestReportTarget,
  mod,
  newUser,
  post,
  runId,
  submitReport,
  uniq,
} from './helpers.js';

test('reported post is removed by a moderator; author and reporter are notified', async ({ browser }) => {
  const author = await newUser(browser, 'author');
  const reporter = await newUser(browser, 'reporter');
  const bystander = await newUser(browser, 'reader');

  const title = `Cheap watches ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'Visit spam.example for 90% off watches!!!' });

  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Spam', details: 'Obvious advertising' });
  await expectReportStatus(reporter.page, `post:${postId}`, 'Under review');

  // Moderator: the job shows up in Coop with the report details.
  const page = await consolePage(browser);
  // The console looks the reporter up when the job opens: reopen until Coop has the reporter's
  // user item (synced at signup, then processed by Coop's item worker).
  await expect(async () => {
    await mod.open(page, post(postId));
    await expect(page.getByText(`User: ${reporter.username}`)).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await expect(page.getByText(title).first()).toBeVisible();
  await expect(page.getByText('Obvious advertising')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Spam', reason: 'Commercial spam' });

  // Webhook -> the post disappears for everyone else...
  await expectPostShows(bystander.page, postId, 'post-removed');
  await bystander.page.goto('/');
  await expect(bystander.page.getByText(title)).toHaveCount(0);

  // ...the author sees it flagged, with a way to appeal...
  await expectNotification(author.page, `removed your post "${title}" for violating Spam`);
  await author.page.goto(`/posts/${postId}`);
  await expect(author.page.getByTestId('post-removed-own')).toBeVisible();

  // ...and the reporter learns the outcome.
  await expectNotification(reporter.page, 'took action for violating Spam');
  await expectReportStatus(reporter.page, `post:${postId}`, 'Action taken');
});

test('reported user is suspended from the Coop console; reporter notified', async ({ browser }) => {
  const troll = await newUser(browser, 'troll', { bio: 'I will find you all' });
  const reporter = await newUser(browser, 'victim');
  await createPost(troll.page, { title: 'hello', body: 'you are all idiots' });

  await reporter.page.goto(`/users/${troll.username}`);
  const trollRef = await reporter.page.locator('ts-report-button').getAttribute('target');
  await submitReport(reporter.page, trollRef, { reason: 'Harassment', details: 'Threatening bio and insulting posts' });

  const page = await consolePage(browser);
  // The user's item id is what we reported; read it from the reporter's list.
  const target = await latestReportTarget(reporter.page);
  expect(target).toBe(trollRef);
  await mod.open(page, { entity: 'user', id: target.split(':')[1] });
  await expect(page.getByText('Threatening bio and insulting posts')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Suspend user', policy: 'Harassment', reason: 'Threats' });

  // The troll is suspended: banner, no post form, and posting is refused.
  // Wait on the server-rendered state: the banner is fetched by the browser, so it can show on a
  // page rendered just before the suspension landed.
  await expect(async () => {
    await troll.page.goto('/');
    await expect(troll.page.getByTestId('suspended-badge')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await expect(troll.page.locator('ts-suspended-banner .ts-banner')).toBeVisible();
  await expect(troll.page.getByTestId('submit-post')).toHaveCount(0);
  await expect(troll.page.getByTestId('posting-suspended')).toBeVisible();
  await expect(troll.page.getByTestId('suspended-badge')).toBeVisible();
  const res = await troll.page.request.post('/posts', { multipart: { title: 'x', body: 'y' } });
  expect(res.status()).toBe(403);
  await expectNotification(troll.page, 'Your account was suspended for violating Harassment');
  await reporter.page.goto(`/users/${troll.username}`);
  await expect(reporter.page.getByTestId('profile-suspended')).toBeVisible();

  await expectNotification(reporter.page, `We reviewed the user @${troll.username} and took action`);
  await expectReportStatus(reporter.page, target, 'Action taken');
});

test('reported comment is ignored by the moderator; reporter told no violation, comment stays', async ({ browser }) => {
  const author = await newUser(browser, 'poster');
  const commenter = await newUser(browser, 'commenter');
  const reporter = await newUser(browser, 'touchy');
  const postId = await createPost(author.page, { title: 'Favourite pizza?', body: 'Mine is margherita' });
  await addComment(author.page, postId, 'Anyone else?');
  const commentBody = `Pineapple belongs on pizza ${uniq('')}`;
  const commentId = await addComment(commenter.page, postId, commentBody);

  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `comment:${commentId}`, { reason: 'Hate speech', details: 'This is an attack on Italians' });

  const page = await consolePage(browser);
  await mod.open(page, { entity: 'comment', id: commentId });
  // Thread context sent with the report is shown to the moderator.
  await expect(page.getByText(commentBody).first()).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Ignore' });

  await expectNotification(reporter.page, 'found it does not violate our guidelines');
  await expectReportStatus(reporter.page, `comment:${commentId}`, 'No violation found');
  await commenter.page.goto(`/posts/${postId}`);
  await expect(commenter.page.getByTestId('comment').filter({ hasText: commentBody })).toBeVisible();
});

test('moderator warns the author of a reported comment; comment stays, author warned', async ({ browser }) => {
  const author = await newUser(browser, 'op');
  const rude = await newUser(browser, 'rude');
  const reporter = await newUser(browser, 'mod-helper');
  const postId = await createPost(author.page, { title: 'Show your desk setup', body: 'Mine is a mess' });
  const commentBody = `Ugly desk, ugly person ${uniq('')}`;
  const commentId = await addComment(rude.page, postId, commentBody);

  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `comment:${commentId}`, { reason: 'Harassment' });

  const page = await consolePage(browser);
  await mod.open(page, { entity: 'comment', id: commentId });
  await mod.submitInConsole(page, { decision: 'Warn user', policy: 'Harassment', reason: 'Be civil' });

  // The webhook targets the comment; its author is warned (payload.creator).
  await expectNotification(rude.page, 'Warning from the moderators about your comment');
  await expectNotification(reporter.page, 'took action for violating Harassment');
  await rude.page.goto(`/posts/${postId}`);
  await expect(rude.page.getByTestId('comment').filter({ hasText: commentBody })).toBeVisible();
});

test('user report on an image post -> moderator removes it and suspends its author in one decision', async ({ browser, request }) => {
  const author = await newUser(browser, 'reported');
  const id = await createPost(author.page, { title: 'View', body: `nice view ${runId()}`, image: images.unique() });
  await expectMyStatus(author.page, id, 'published', 5_000);
  expect((await debugItem(request, post(id))).gate).toMatchObject({ verdict: 'allow' });

  // A different user reports it through the app -> Coop report API.
  const reporter = await newUser(browser, 'reporter');
  await reporter.page.goto(`/posts/${id}`);
  await submitReport(reporter.page, `post:${id}`, { reason: 'Prohibited imagery', details: 'this is stolen from my portfolio' });

  await mod.waitForJob(post(id), { timeoutMs: 90_000 });
  const page = await consolePage(browser);
  await mod.open(page, post(id));
  await expect(page.getByText('this is stolen from my portfolio')).toBeVisible();
  await mod.submitInConsole(page, { decision: ['Remove content', 'Suspend user'], policy: 'Prohibited imagery' });

  await expectWebhook(request, post(id), { kind: 'action:remove', outcome: 'applied remove' });
  await expectWebhook(request, post(id), { kind: 'action:suspend', outcome: 'applied suspend' });
  await expectMyStatus(author.page, id, 'removed');
  await expectNotificationKind(author.page, null, 'suspend');
  await author.page.goto('/');
  await expect(author.page.getByTestId('posting-suspended')).toBeVisible();
});
