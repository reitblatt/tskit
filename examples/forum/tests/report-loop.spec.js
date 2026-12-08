// Full loop against the real services:
//   forum user reports  ->  Coop review queue  ->  moderator decides in Coop's
//   real review console (Playwright)  ->  signed webhook  ->  forum effect +
//   notifications.
import { expect, test } from '@playwright/test';

import { coopConfig, coopModeratorPage, decide, openJobFor } from './helpers/coop-ui.js';
import { addComment, createPost, expectNotification, expectReportStatus, newForumUser, submitReport, uniq } from './helpers/forum.js';

const T = coopConfig.itemTypes;

test('reported post is removed by a moderator; author and reporter are notified', async ({ browser }) => {
  const author = await newForumUser(browser, 'author');
  const reporter = await newForumUser(browser, 'reporter');
  const bystander = await newForumUser(browser, 'reader');

  const title = `Cheap watches ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'Visit spam.example for 90% off watches!!!' });

  await reporter.page.goto(`/posts/${postId}`);
  await reporter.page.getByTestId('report-post').click();
  await submitReport(reporter.page, { reason: 'Spam', details: 'Obvious advertising' });
  await expectReportStatus(reporter.page, postId, 'Under review');

  // Moderator: the job shows up in Coop with the report details.
  const mod = await coopModeratorPage(browser);
  await openJobFor(mod, { queue: 'reports', item: { id: postId, typeId: T.post } });
  await expect(mod.getByText(title).first()).toBeVisible();
  await expect(mod.getByText('Obvious advertising')).toBeVisible();
  await expect(mod.getByText(`User: ${reporter.username}`)).toBeVisible();
  await decide(mod, { decision: 'Remove content', policy: 'Spam', reason: 'Commercial spam' });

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
  await expectReportStatus(reporter.page, postId, 'Action taken');
});

test('reported user is suspended from the Coop console; reporter notified', async ({ browser }) => {
  const troll = await newForumUser(browser, 'troll', { bio: 'I will find you all' });
  const reporter = await newForumUser(browser, 'victim');
  await createPost(troll.page, { title: 'hello', body: 'you are all idiots' });

  await reporter.page.goto(`/users/${troll.username}`);
  await reporter.page.getByTestId('report-user').click();
  await submitReport(reporter.page, { reason: 'Harassment', details: 'Threatening bio and insulting posts' });

  const mod = await coopModeratorPage(browser);
  // The user's item id is what we reported; read it from the reporter's list.
  await reporter.page.goto('/reports');
  const userId = await reporter.page.getByTestId('my-report').first().getAttribute('data-target');
  await openJobFor(mod, { queue: 'reports', item: { id: userId, typeId: T.user } });
  await expect(mod.getByText('Threatening bio and insulting posts')).toBeVisible();
  await decide(mod, { decision: 'Suspend user', policy: 'Harassment', reason: 'Threats' });

  // The troll is suspended: banner, and posting is refused.
  await expect(async () => {
    await troll.page.goto('/');
    await expect(troll.page.getByTestId('suspended-banner')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await expect(troll.page.getByTestId('submit-post')).toHaveCount(0);
  const res = await troll.page.request.post('/posts', { form: { title: 'x', body: 'y' } });
  expect(res.status()).toBe(403);
  await expectNotification(troll.page, 'Your account was suspended for violating Harassment');

  await expectNotification(reporter.page, `We reviewed the user @${troll.username} and took action`);
  await expectReportStatus(reporter.page, userId, 'Action taken');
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
  await reporter.page.getByTestId('comment').filter({ hasText: commentBody }).getByTestId('report-comment').click();
  await submitReport(reporter.page, { reason: 'Hate speech', details: 'This is an attack on Italians' });

  const mod = await coopModeratorPage(browser);
  await openJobFor(mod, { queue: 'reports', item: { id: commentId, typeId: T.comment } });
  // Thread context we sent with the report is shown to the moderator.
  await expect(mod.getByText(commentBody).first()).toBeVisible();
  await decide(mod, { decision: 'Ignore' });

  await expectNotification(reporter.page, 'found it does not violate our guidelines');
  await expectReportStatus(reporter.page, commentId, 'No violation found');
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
  await reporter.page.getByTestId('comment').filter({ hasText: commentBody }).getByTestId('report-comment').click();
  await submitReport(reporter.page, { reason: 'Harassment' });

  const mod = await coopModeratorPage(browser);
  await openJobFor(mod, { queue: 'reports', item: { id: commentId, typeId: T.comment } });
  await decide(mod, { decision: 'Warn user', policy: 'Harassment', reason: 'Be civil' });

  // The webhook targets the comment; the app warns its author (payload.creator).
  await expectNotification(rude.page, 'Warning from the moderators about your comment');
  await expectNotification(reporter.page, 'took action for violating Harassment');
  await rude.page.goto(`/posts/${postId}`);
  await expect(rude.page.getByTestId('comment').filter({ hasText: commentBody })).toBeVisible();
});
