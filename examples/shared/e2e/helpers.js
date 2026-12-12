// Drives the reference app as its users (pages, forms and data-testids from SPEC.md), and Coop as
// the moderator. The example under test is TSKIT_EXAMPLE_DIR (set by ../playwright.js).
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { expect } from '@playwright/test';
import { Moderator } from '@tskit/testing';

export { images } from '../images.js';

const exampleDir = process.env.TSKIT_EXAMPLE_DIR;
if (!exampleDir) throw new Error('TSKIT_EXAMPLE_DIR is not set: run the suite through an example’s playwright.config.js');

/** The web-only second instance, or undefined when the example runs one instance. */
export const SECOND_URL = process.env.E2E_SECOND_URL;

export const mod = await Moderator.fromConfig(join(exampleDir, 'tskit.config.js'));

export const runId = () => randomBytes(4).toString('hex');
let counter = 0;
export const uniq = (prefix) => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export const post = (id) => ({ entity: 'post', id });
export const comment = (id) => ({ entity: 'comment', id });
export const user = (id) => ({ entity: 'user', id });

// ---------------------------------------------------------------- the app, as its users

/** A signed-up, logged-in user in its own browser context; `baseURL` picks the instance. */
export async function newUser(browser, prefix, { bio = 'Just here to chat', baseURL } = {}) {
  const context = await browser.newContext(baseURL ? { baseURL } : {});
  const page = await context.newPage();
  const username = uniq(prefix);
  await page.goto('/signup');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill('correct-horse');
  await page.getByLabel('Bio').fill(bio);
  await page.getByRole('button', { name: 'Sign up' }).click();
  await expect(page.getByTestId('whoami')).toHaveText(`@${username}`);
  return { username, page, context };
}

/** Creates a post through the home page form; returns its id. With `image`, the upload gate runs. */
export async function createPost(page, { title = `Post ${runId()}`, body, image }) {
  await page.goto('/');
  const form = page.getByTestId('new-post-form');
  await form.getByLabel('Title').fill(title);
  await form.getByLabel('Body').fill(body);
  if (image) await form.getByLabel('Image').setInputFiles(await image);
  await form.getByTestId('submit-post').click();
  await page.waitForURL(/\/posts\/[^/?#]+(\?.*)?$/);
  const id = new URL(page.url()).pathname.split('/')[2];
  await expect(page.getByTestId('post')).toHaveAttribute('data-id', id);
  return id;
}

export async function addComment(page, postId, body) {
  await page.goto(`/posts/${postId}`);
  await page.getByLabel('Add a comment').fill(body);
  await page.getByTestId('submit-comment').click();
  const c = page.getByTestId('comment').filter({ hasText: body });
  await expect(c).toBeVisible();
  return c.getAttribute('data-id');
}

/** The <ts-report-button> for a target such as `post:p_1`. */
export const reportButton = (page, target) => page.locator(`ts-report-button[target="${target}"]`);

/** Clicks the report button for `target` on the current page, fills the dialog and sends it. */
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

/** The user's most recent report target, e.g. `user:u_…`. */
export async function latestReportTarget(page) {
  await page.goto('/reports');
  return page.locator('ts-my-reports li').first().getAttribute('data-target');
}

/** A notification containing `text`. */
export async function expectNotification(page, text, timeout = 30_000) {
  await expect(async () => {
    await page.goto('/notifications');
    await expect(page.locator('ts-notifications li').filter({ hasText: text })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout });
}

/** Exactly one notification of `kind` about the post (or, with `postId` null, of that kind at all). */
export async function expectNotificationKind(page, postId, kind, timeout = 30_000) {
  const ref = postId ? `[data-ref="post:${postId}"]` : '';
  await expect(async () => {
    await page.goto('/notifications');
    await expect(page.locator(`ts-notifications li[data-kind="${kind}"]${ref}`)).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout });
}

/** The post's card on "My posts" (/me). */
export const myPost = (page, id) => page.locator(`[data-testid=my-post][data-id="${id}"]`);

/** Waits until the post shows `status` (published | held | blocked | removed) on the author's "My posts". */
export async function expectMyStatus(page, postId, status, timeout = 60_000) {
  await expect(async () => {
    await page.goto('/me');
    await expect(myPost(page, postId)).toHaveAttribute('data-status', status, { timeout: 1000 });
  }).toPass({ timeout, intervals: [1000, 2000] });
}

/** Appeals from the post's card on /me. */
export async function appealFromMyPosts(page, postId, reason) {
  await page.goto('/me');
  const card = myPost(page, postId);
  await card.locator('textarea[name=reason]').fill(reason);
  await card.getByRole('button', { name: 'Submit appeal' }).click();
  await expect(card.locator('.ts-appeal-status')).toHaveText(/pending|submitted/);
}

/** Appeals the decision with `effect` from the account page's decision list. */
export async function appealFromAccount(page, effect, reason) {
  await page.goto('/account');
  const decision = page.locator(`ts-appeal-form li[data-effect="${effect}"]`);
  await decision.getByRole('button', { name: 'Appeal this decision' }).click();
  await decision.getByLabel('Why should we reconsider?').fill(reason);
  await decision.getByRole('button', { name: 'Submit appeal' }).click();
  await expect(page.locator('ts-appeal-form').getByRole('status')).toContainText('appeal was submitted');
  await expect(page.locator('ts-appeal-form .ts-appeal-status')).toHaveText(/pending|submitted/);
}

/** Keeps reloading the post as `page` until `testId` shows (e.g. `post-removed` once a webhook applied). */
export async function expectPostShows(page, postId, testId, timeout = 30_000) {
  await expect(async () => {
    await page.goto(`/posts/${postId}`);
    await expect(page.getByTestId(testId)).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout });
}

/** The app's row, its upload gate result, tskit's ledger and the webhooks received for an item (debug route). */
export async function debugItem(request, ref) {
  const res = await request.get(`/_debug/items/${ref.entity}/${encodeURIComponent(ref.id)}`);
  expect(res.status()).toBe(200);
  return res.json();
}

/** Waits for a processed webhook about the item, e.g. `{ kind: 'action:remove', outcome: /^applied/ }`. */
export async function expectWebhook(request, ref, { kind, outcome }, timeout = 60_000) {
  await expect(async () => {
    const { webhooks } = await debugItem(request, ref);
    expect(webhooks.some((w) => w.kind === kind && !w.error && (outcome instanceof RegExp ? outcome.test(w.outcome) : w.outcome === outcome))).toBe(true);
  }).toPass({ timeout, intervals: [1000, 2000] });
}

// ---------------------------------------------------------------- Coop, as the moderator

/** A logged-in page on Coop's review console. */
export async function consolePage(browser) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
  const page = await context.newPage();
  await mod.loginConsole(page);
  return page;
}
