// Drives the forum app as its end users.
import { expect } from '@playwright/test';

let counter = 0;
export const uniq = (prefix) => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** A logged-in forum user in its own browser context. */
export async function newForumUser(browser, prefix, { bio = 'Just here to chat' } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const username = uniq(prefix);
  await page.goto('/signup');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill('correct-horse');
  await page.getByLabel('Bio').fill(bio);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('link', { name: `@${username}` })).toBeVisible();
  return { username, page, context };
}

export async function createPost(page, { title, body }) {
  await page.goto('/');
  await page.getByLabel('Title').fill(title);
  await page.getByLabel("What's on your mind?").fill(body);
  await page.getByTestId('submit-post').click();
  await expect(page.getByTestId('post-body')).toHaveText(body);
  return page.url().split('/posts/')[1];
}

export async function addComment(page, postId, body) {
  await page.goto(`/posts/${postId}`);
  await page.getByLabel('Add a comment').fill(body);
  await page.getByTestId('submit-comment').click();
  const comment = page.getByTestId('comment').filter({ hasText: body });
  await expect(comment).toBeVisible();
  return comment.getAttribute('data-id');
}

/** Opens the report form from the given page location and submits it. */
export async function submitReport(page, { reason, details }) {
  await page.getByTestId('report-reason').selectOption({ label: reason });
  if (details) await page.getByTestId('report-details').fill(details);
  await page.getByTestId('submit-report').click();
  await expect(page.getByTestId('flash')).toContainText('sent to our moderators');
}

/** Wait until the app has handed the report to Coop (outbox delivered). */
export async function expectReportStatus(page, targetId, status) {
  await expect(async () => {
    await page.goto('/reports');
    await expect(page.locator(`[data-testid="my-report"][data-target="${targetId}"] [data-testid="report-status"]`)).toHaveText(
      status,
      { timeout: 1000 },
    );
  }).toPass({ timeout: 30_000 });
}

export async function expectNotification(page, text) {
  await expect(async () => {
    await page.goto('/notifications');
    await expect(page.getByTestId('notification').filter({ hasText: text })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
}

export async function debugState(request) {
  const res = await request.get('/_debug/state');
  return res.json();
}
