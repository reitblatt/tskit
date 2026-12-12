// Two forum processes on one Postgres database: users act through :4101 (web only) while Coop's
// webhooks go to :4100, which also runs the pg-boss sync worker and tskit's poller. Sync jobs,
// reports, the ledger and notifications are shared through the database, so :4100 sends what
// :4101 queued and :4101 shows what :4100 applied.
import { expect, test } from '@playwright/test';

import { createPost, expectNotification, expectReportStatus, newForumUser, submitReport, uniq } from './helpers/forum.js';
import { consolePage, mod } from './helpers/moderator.js';

const SECOND = 'http://localhost:4101';

test('a post reported through the second instance is removed, and its appeal is decided once', async ({ browser }) => {
  const author = await newForumUser(browser, 'author2p', { baseURL: SECOND });
  const reporter = await newForumUser(browser, 'reporter2p', { baseURL: SECOND });
  const title = `Two instances ${uniq('')}`;
  const postId = await createPost(author.page, { title, body: 'Visit spam.example for cheap watches' });
  await reporter.page.goto(`/posts/${postId}`);
  await submitReport(reporter.page, `post:${postId}`, { reason: 'Spam', details: 'Sent through the second instance' });

  const page = await consolePage(browser);
  await mod.open(page, { entity: 'post', id: postId });
  await expect(page.getByText('Sent through the second instance')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Remove content', policy: 'Spam', reason: 'Spam' });

  // The webhook went to :4100; the removal and the notices show on :4101.
  await expect(async () => {
    await reporter.page.goto(`/posts/${postId}`);
    await expect(reporter.page.getByTestId('post-removed')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await expectNotification(author.page, `removed your post "${title}"`);
  await expectReportStatus(reporter.page, `post:${postId}`, 'Action taken');

  await author.page.goto('/account');
  const decision = author.page.locator('ts-appeal-form li[data-effect="remove"]');
  await decision.getByRole('button', { name: 'Appeal this decision' }).click();
  await decision.getByLabel('Why should we reconsider?').fill('Filed through the second instance');
  await decision.getByRole('button', { name: 'Submit appeal' }).click();
  await expect(author.page.locator('ts-appeal-form').getByRole('status')).toContainText('appeal was submitted');

  await mod.open(page, { entity: 'post', id: postId }, { appeals: true });
  await expect(page.getByText('Filed through the second instance')).toBeVisible();
  await mod.submitInConsole(page, { decision: 'Accept Appeal', reason: 'Not spam after all' });

  await expectNotification(author.page, 'Your appeal was accepted');
  await author.page.goto('/notifications');
  await expect(author.page.locator('ts-notifications li').filter({ hasText: 'Your appeal was accepted' })).toHaveCount(1);
  await reporter.page.goto(`/posts/${postId}`);
  await expect(reporter.page.getByTestId('post-body')).toBeVisible();
});
