// Drives the forum app as its end users.
import { expect } from '@playwright/test';

let counter = 0;
export const uniq = (prefix) => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** A logged-in forum user in its own browser context; `baseURL` picks the forum instance. */
export async function newForumUser(browser, prefix, { bio = 'Just here to chat', baseURL } = {}) {
  const context = await browser.newContext(baseURL ? { baseURL } : {});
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

/** The <ts-report-button> for a target such as `post:p_1`. */
export const reportButton = (page, target) => page.locator(`ts-report-button[target="${target}"]`);

/** Clicks the report button for `target`, fills the dialog and sends it. */
export async function submitReport(page, target, { reason, details }) {
  const button = reportButton(page, target);
  await button.getByRole('button', { name: 'Report' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Reason').selectOption({ label: reason });
  if (details) await dialog.getByLabel('Details (optional)').fill(details);
  await dialog.getByRole('button', { name: 'Send report' }).click();
  await expect(button.getByRole('status')).toContainText('sent to our moderators');
}

export async function expectReportStatus(page, target, status) {
  await expect(async () => {
    await page.goto('/reports');
    await expect(page.locator(`ts-my-reports li[data-target="${target}"] .ts-report-status`)).toHaveText(status, { timeout: 1000 });
  }).toPass({ timeout: 30_000 });
}

/** The reporter's most recent report target, e.g. `user:u_…`. */
export async function latestReportTarget(page) {
  await page.goto('/reports');
  return page.locator('ts-my-reports li').first().getAttribute('data-target');
}

export async function expectNotification(page, text) {
  await expect(async () => {
    await page.goto('/notifications');
    await expect(page.locator('ts-notifications li').filter({ hasText: text })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
}

export async function debugState(request) {
  const res = await request.get('/_debug/state');
  return res.json();
}
