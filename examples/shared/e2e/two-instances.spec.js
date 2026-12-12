// Two app instances on one database: users act through the second (web only) while Coop's
// webhooks go to the first, which also runs the sync worker and tskit's poller. Sync jobs, reports,
// the ledger and notifications are shared through the database, so the first sends what the second
// queued and the second shows what the first applied.
import { expect, test } from '@playwright/test';

import { appealFromAccount, consolePage, createPost, expectNotification, expectPostShows, expectReportStatus, mod, newUser, post, SECOND_URL, submitReport, uniq } from './helpers.js';

test.skip(!SECOND_URL, 'this example runs a single instance (see its README)');

test('a post reported through the second instance is removed, and its appeal is decided once', async ({ browser }) => {
  const author = await newUser(browser, 'author2p', { baseURL: SECOND_URL });
  const reporter = await newUser(browser, 'reporter2p', { baseURL: SECOND_URL });
  const title = `Two instances ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'Visit spam.example for cheap watches' });
  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Spam', details: 'Sent through the second instance' });

  const page = await consolePage(browser);
  await mod.open(page, post(postId));
  await expect(page.getByText('Sent through the second instance')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Spam', reason: 'Spam' });

  // The webhook went to the first instance; the removal and the notices show on the second.
  await expectPostShows(reporter.page, postId, 'post-removed');
  await expectNotification(author.page, `removed your post "${title}"`);
  await expectReportStatus(reporter.page, `post:${postId}`, 'Action taken');

  await appealFromAccount(author.page, 'remove', 'Filed through the second instance');
  await mod.open(page, post(postId), { appeals: true });
  await expect(page.getByText('Filed through the second instance')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Accept Appeal', reason: 'Not spam after all' });

  await expectNotification(author.page, 'Your appeal was accepted');
  await author.page.goto('/notifications');
  await expect(author.page.locator('ts-notifications li').filter({ hasText: 'Your appeal was accepted' })).toHaveCount(1);
  await reporter.page.goto(`/posts/${postId}`);
  await expect(reporter.page.getByTestId('post-body')).toBeVisible();
});
