// Appeals: a user whose content was removed (or account suspended) appeals in
// the forum -> Coop appeals queue -> moderator overturns/upholds in Coop's
// review console -> appeal webhook -> forum restores (or not) and notifies.
import { expect, test } from '@playwright/test';

import { coopConfig, coopModeratorPage, decide, openJobFor } from './helpers/coop-ui.js';
import { createPost, expectNotification, newForumUser, submitReport, uniq } from './helpers/forum.js';

const T = coopConfig.itemTypes;

async function appealFromAccount(page, effect, reason) {
  await page.goto('/account');
  await page.locator(`[data-testid="moderation-action"][data-effect="${effect}"]`).getByTestId('appeal-link').click();
  await page.getByTestId('appeal-reason').fill(reason);
  await page.getByTestId('submit-appeal').click();
  await expect(page.getByTestId('flash')).toContainText('appeal was submitted');
  await expect(page.getByTestId('appeal-status')).toHaveText(/pending|submitted/);
}

test('removed post is restored when the moderator accepts the appeal', async ({ browser }) => {
  const author = await newForumUser(browser, 'appellant');
  const reporter = await newForumUser(browser, 'flagger');
  const reader = await newForumUser(browser, 'reader');
  const title = `Handmade watches ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'I make watches as a hobby, happy to share photos' });
  await reporter.page.goto(`/posts/${postId}`);
  await reporter.page.getByTestId('report-post').click();
  await submitReport(reporter.page, { reason: 'Spam' });

  const mod = await coopModeratorPage(browser);
  await openJobFor(mod, { queue: 'reports', item: { id: postId, typeId: T.post } });
  await decide(mod, { decision: 'Remove content', policy: 'Spam', reason: 'Looks like spam' });
  await expectNotification(author.page, `removed your post "${title}"`);

  await appealFromAccount(author.page, 'remove-content', 'I make these watches myself, nothing is for sale');

  // The appeal lands in Coop's appeals queue with the user's reason and the
  // original action/policy.
  await openJobFor(mod, { queue: 'appeals', item: { id: postId, typeId: T.post } });
  await expect(mod.getByText('I make these watches myself, nothing is for sale')).toBeVisible();
  await expect(mod.getByText('Actions Taken')).toBeVisible();
  await decide(mod, { decision: 'Accept Appeal', reason: 'Hobby post, not spam' });

  await expectNotification(author.page, 'Your appeal was accepted');
  await author.page.goto('/account');
  await expect(author.page.getByTestId('action-reversed')).toBeVisible();
  await reader.page.goto('/');
  await expect(reader.page.getByText(title)).toBeVisible();
  await reader.page.goto(`/posts/${postId}`);
  await expect(reader.page.getByTestId('post-body')).toBeVisible();
});

test('suspension stands when the moderator rejects the appeal', async ({ browser }) => {
  const troll = await newForumUser(browser, 'spammer', { bio: 'Buy followers at cheap.example' });
  const reporter = await newForumUser(browser, 'flagger');
  await reporter.page.goto(`/users/${troll.username}`);
  await reporter.page.getByTestId('report-user').click();
  await submitReport(reporter.page, { reason: 'Spam' });
  await reporter.page.goto('/reports');
  const userId = await reporter.page.getByTestId('my-report').first().getAttribute('data-target');

  const mod = await coopModeratorPage(browser);
  await openJobFor(mod, { queue: 'reports', item: { id: userId, typeId: T.user } });
  await decide(mod, { decision: 'Suspend user', policy: 'Spam', reason: 'Spam account' });
  await expectNotification(troll.page, 'Your account was suspended');

  // Suspended users can still reach their account page to appeal.
  await appealFromAccount(troll.page, 'suspend-user', 'Please give me another chance');
  await openJobFor(mod, { queue: 'appeals', item: { id: userId, typeId: T.user } });
  await expect(mod.getByText('Please give me another chance')).toBeVisible();
  await decide(mod, { decision: 'Reject Appeal', reason: 'Clear spam account' });

  await expectNotification(troll.page, 'the original decision on your account stands');
  await troll.page.goto('/account');
  await expect(troll.page.getByTestId('appeal-status')).toHaveText('rejected');
  await expect(troll.page.getByTestId('suspended-banner')).toBeVisible();
});
