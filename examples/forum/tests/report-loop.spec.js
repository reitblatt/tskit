// Full loop against the real services:
//   forum user reports  ->  Coop review queue  ->  moderator decides in Coop's
//   real review console (Playwright)  ->  signed webhook  ->  forum effect +
//   notifications.
import { expect, test } from '@playwright/test';

import { addComment, createPost, expectNotification, expectReportStatus, latestReportTarget, newForumUser, submitReport, uniq } from './helpers/forum.js';
import { consolePage, mod } from './helpers/moderator.js';

test('reported post is removed by a moderator; author and reporter are notified', async ({ browser }) => {
  const author = await newForumUser(browser, 'author');
  const reporter = await newForumUser(browser, 'reporter');
  const bystander = await newForumUser(browser, 'reader');

  const title = `Cheap watches ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'Visit spam.example for 90% off watches!!!' });

  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Spam', details: 'Obvious advertising' });
  await expectReportStatus(reporter.page, `post:${postId}`, 'Under review');

  // Moderator: the job shows up in Coop with the report details.
  const page = await consolePage(browser);
  // The console looks the reporter up when the job opens: reopen until Coop has the reporter's
  // user item (synced at signup through the queue, then processed by Coop's item worker).
  await expect(async () => {
    await mod.open(page, { entity: 'post', id: postId });
    await expect(page.getByText(`User: ${reporter.username}`)).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await expect(page.getByText(title).first()).toBeVisible();
  await expect(page.getByText('Obvious advertising')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Spam', reason: 'Commercial spam' });

  // Webhook -> the post disappears for everyone else...
  await expect(async () => {
    await bystander.page.goto(`/posts/${postId}`);
    await expect(bystander.page.getByTestId('post-removed')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await bystander.page.goto('/');
  await expect(bystander.page.getByText(title)).toHaveCount(0);

  // ...the author sees it flagged, with a way to appeal...
  await expectNotification(author.page, `removed your post "${title}" for violating Spam`);
  await author.page.goto(`/posts/${postId}`);
  await expect(author.page.getByTestId('post-removed-own')).toBeVisible();

  // ...and the reporter learns the outcome.
  await expectNotification(reporter.page, `took action for violating Spam`);
  await expectReportStatus(reporter.page, `post:${postId}`, 'Action taken');
});

test('reported user is suspended from the Coop console; reporter notified', async ({ browser }) => {
  const troll = await newForumUser(browser, 'troll', { bio: 'I will find you all' });
  const reporter = await newForumUser(browser, 'victim');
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

  // The troll is suspended: banner, and posting is refused.
  await expect(async () => {
    await troll.page.goto('/');
    await expect(troll.page.locator('ts-suspended-banner .ts-banner')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await expect(troll.page.getByTestId('submit-post')).toHaveCount(0);
  const res = await troll.page.request.post('/posts', { form: { title: 'x', body: 'y' } });
  expect(res.status()).toBe(403);
  await expectNotification(troll.page, 'Your account was suspended for violating Harassment');

  await expectNotification(reporter.page, `We reviewed the user @${troll.username} and took action`);
  await expectReportStatus(reporter.page, target, 'Action taken');
});

test('reported comment is ignored by the moderator; reporter told no violation, comment stays', async ({ browser }) => {
  const author = await newForumUser(browser, 'poster');
  const commenter = await newForumUser(browser, 'commenter');
  const reporter = await newForumUser(browser, 'touchy');
  const postId = await createPost(author.page, { title: 'Favourite pizza?', body: 'Mine is margherita' });
  await addComment(author.page, postId, 'Anyone else?');
  const commentBody = `Pineapple belongs on pizza ${uniq('')}`;
  const commentId = await addComment(commenter.page, postId, commentBody);

  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `comment:${commentId}`, { reason: 'Hate speech', details: 'This is an attack on Italians' });

  const page = await consolePage(browser);
  await mod.open(page, { entity: 'comment', id: commentId });
  // Thread context we sent with the report is shown to the moderator.
  await expect(page.getByText(commentBody).first()).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Ignore' });

  await expectNotification(reporter.page, 'found it does not violate our guidelines');
  await expectReportStatus(reporter.page, `comment:${commentId}`, 'No violation found');
  await commenter.page.goto(`/posts/${postId}`);
  await expect(commenter.page.getByTestId('comment').filter({ hasText: commentBody })).toBeVisible();
});

test('moderator warns the author of a reported comment; comment stays, author warned', async ({ browser }) => {
  const author = await newForumUser(browser, 'op');
  const rude = await newForumUser(browser, 'rude');
  const reporter = await newForumUser(browser, 'mod-helper');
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
