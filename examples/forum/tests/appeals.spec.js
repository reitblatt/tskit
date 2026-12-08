// Appeals: a user whose content was removed (or account suspended) appeals in
// the forum -> Coop appeals queue -> moderator overturns/upholds in Coop's
// review console -> appeal webhook -> forum restores (or not) and notifies.
import { expect, test } from '@playwright/test';

import { createPost, expectNotification, latestReportTarget, newForumUser, submitReport, uniq } from './helpers/forum.js';
import { consolePage, mod } from './helpers/moderator.js';

async function appealFromAccount(page, effect, reason) {
  await page.goto('/account');
  const decision = page.locator(`ts-appeal-form li[data-effect="${effect}"]`);
  await decision.getByRole('button', { name: 'Appeal this decision' }).click();
  await decision.getByLabel('Why should we reconsider?').fill(reason);
  await decision.getByRole('button', { name: 'Submit appeal' }).click();
  await expect(page.locator('ts-appeal-form').getByRole('status')).toContainText('appeal was submitted');
  await expect(page.locator('ts-appeal-form .ts-appeal-status')).toHaveText(/pending|submitted/);
}

test('removed post is restored when the moderator accepts the appeal', async ({ browser }) => {
  const author = await newForumUser(browser, 'appellant');
  const reporter = await newForumUser(browser, 'flagger');
  const reader = await newForumUser(browser, 'reader');
  const title = `Handmade watches ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'I make watches as a hobby, happy to share photos' });
  const post = { entity: 'post', id: postId };
  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Spam' });

  const page = await consolePage(browser);
  await mod.open(page, post);
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Spam', reason: 'Looks like spam' });
  await expectNotification(author.page, `removed your post "${title}"`);

  await appealFromAccount(author.page, 'remove', 'I make these watches myself, nothing is for sale');

  // The appeal lands in Coop's appeals queue with the user's reason and the
  // original action/policy.
  await mod.open(page, post, { appeals: true });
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
  const troll = await newForumUser(browser, 'spammer', { bio: 'Buy followers at cheap.example' });
  const reporter = await newForumUser(browser, 'flagger');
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
