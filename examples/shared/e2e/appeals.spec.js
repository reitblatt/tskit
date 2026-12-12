// Appeals: a user appeals a removal or suspension in the app -> Coop appeals queue -> the
// moderator accepts or rejects in Coop's review console -> appeal webhook -> the app restores (or
// not) and notifies.
import { expect, test } from '@playwright/test';

import {
  appealFromAccount,
  appealFromMyPosts,
  consolePage,
  createPost,
  expectMyStatus,
  expectNotification,
  expectNotificationKind,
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

test('removed post is restored when the moderator accepts the appeal', async ({ browser }) => {
  const author = await newUser(browser, 'appellant');
  const reporter = await newUser(browser, 'flagger');
  const reader = await newUser(browser, 'reader');
  const title = `Handmade watches ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'I make watches as a hobby, happy to share photos' });
  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Spam' });

  const page = await consolePage(browser);
  await mod.open(page, post(postId));
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Spam', reason: 'Looks like spam' });
  await expectNotification(author.page, `removed your post "${title}"`);

  await appealFromAccount(author.page, 'remove', 'I make these watches myself, nothing is for sale');

  // The appeal lands in Coop's appeals queue with the user's reason and the original action/policy.
  await mod.open(page, post(postId), { appeals: true });
  await expect(page.getByText('I make these watches myself, nothing is for sale')).toBeVisible();
  await expect(page.getByText('Actions Taken')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Accept Appeal', reason: 'Hobby post, not spam' });

  await expectNotification(author.page, 'Your appeal was accepted');
  await author.page.goto('/account');
  await expect(author.page.locator('ts-appeal-form .ts-appeal-status[data-status="reversed"]')).toBeVisible();
  await reader.page.goto('/');
  await expect(reader.page.getByText(title)).toBeVisible();
  await reader.page.goto(`/posts/${postId}`);
  await expect(reader.page.getByTestId('post-body')).toBeVisible();
});

test('suspension stands when the moderator rejects the appeal', async ({ browser }) => {
  const troll = await newUser(browser, 'spammer', { bio: 'Buy followers at cheap.example' });
  const reporter = await newUser(browser, 'flagger');
  await reporter.page.goto(`/users/${troll.username}`);
  const trollRef = await reporter.page.locator('ts-report-button').getAttribute('target');
  await submitReport(reporter.page, trollRef, { reason: 'Spam' });
  const target = await latestReportTarget(reporter.page);
  expect(target).toBe(trollRef);
  const user = { entity: 'user', id: target.split(':')[1] };

  const page = await consolePage(browser);
  await mod.open(page, user);
  await mod.submitInConsole(page, { decision: 'Suspend user', policy: 'Spam', reason: 'Spam account' });
  await expectNotification(troll.page, 'Your account was suspended');

  // Suspended users can still reach their account page to appeal.
  await appealFromAccount(troll.page, 'suspend', 'Please give me another chance');
  await mod.open(page, user, { appeals: true });
  await expect(page.getByText('Please give me another chance')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Reject Appeal', reason: 'Clear spam account' });

  await expectNotification(troll.page, 'the original decision on your account stands');
  await troll.page.goto('/account');
  await expect(troll.page.locator('ts-appeal-form .ts-appeal-status')).toHaveText('rejected');
  await expect(troll.page.locator('ts-suspended-banner .ts-banner')).toBeVisible();
});

test('rule hold -> moderator removes in Coop -> author appeals from My posts -> accepted -> published', async ({ browser, request }) => {
  const author = await newUser(browser, 'appeal');
  const id = await createPost(author.page, { title: 'Prints', body: `selling prints, dm for prices ${runId()}`, image: images.unique() });
  await expectMyStatus(author.page, id, 'held'); // Coop rule -> "Hold for review" webhook

  await mod.waitForJob(post(id), { timeoutMs: 90_000 });
  const console = await consolePage(browser);
  await mod.decide(post(id), 'remove', { via: 'console', page: console, policy: 'spam', reason: 'solicitation' });

  await expectWebhook(request, post(id), { kind: 'action:remove', outcome: 'applied remove' });
  await expectMyStatus(author.page, id, 'removed');
  await expectNotificationKind(author.page, id, 'remove');

  // The author appeals from "My posts" -> Coop appeal API -> appeals queue.
  await appealFromMyPosts(author.page, id, 'It is my own artwork, not spam');

  await mod.decideAppeal(post(id), 'accept', { via: 'console', page: console, timeoutMs: 90_000 });
  await expectWebhook(request, post(id), { kind: 'appeal', outcome: 'appeal accepted; reversed' });
  await expectMyStatus(author.page, id, 'published');
  await expectNotificationKind(author.page, id, 'appeal_accepted');
});
