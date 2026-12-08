// Automated outcomes: no moderator involved.
import { test, expect } from '@playwright/test';
import { signup, upload, images, expectMyStatus, expectNotification, expectEvent, runId } from './helpers.js';

test('benign upload is published and publicly visible', async ({ page, browser, request }) => {
  await signup(page, 'benign');
  const id = await upload(page, images.unique(), `sunset ${runId()}`);
  await expectMyStatus(page, id, 'published', 5_000);

  const anon = await browser.newPage();
  await anon.goto('/');
  await expect(anon.locator(`[data-testid=feed-photo][data-photo-id="${id}"]`)).toBeVisible();
  expect((await anon.request.get(`/p/${id}/image`)).status()).toBe(200);
  await anon.close();

  // Coop received it and no rule fired: there is no positive "all clear" signal from Coop,
  // so the best we can assert is that nothing came back within a few seconds.
  await page.waitForTimeout(5_000);
  await expectEvent(request, id, { source: 'hma-sync', effect: 'published' }, 1_000);
});

for (const [label, file] of [
  ['exact copy', images.knownBad],
  ['slightly altered copy (brightness, noise, JPEG re-encode)', images.knownBadAltered],
]) {
  test(`known-bad bank match is blocked before publishing: ${label}`, async ({ page, browser, request }) => {
    await signup(page, 'kb');
    const id = await upload(page, file(), 'just a picture');
    // Blocked synchronously by the app's HMA lookup: never visible to anyone else.
    await expectMyStatus(page, id, 'blocked', 1_000);
    await expectNotification(page, id, 'blocked', 1_000);
    const anon = await browser.newPage();
    expect((await anon.request.get(`/p/${id}/image`)).status()).toBe(404);
    await anon.close();
    // Coop independently matched the same bank (its rule fired the Remove webhook), which also
    // records the enforcement the uploader needs to appeal.
    await expectEvent(request, id, { source: 'coop-action', effect: 'remove', outcome: 'noop:already-blocked' });
  });
}

test('post-publish takedown: a Coop caption rule quarantines an already-published photo', async ({ page, browser, request }) => {
  await signup(page, 'caption');
  const id = await upload(page, images.unique(), 'great camera, dm for prices');
  // Published immediately (no HMA match), then Coop's async rule sends "Hold photo for review".
  await expectEvent(request, id, { source: 'hma-sync', effect: 'published' }, 1_000);
  await expectMyStatus(page, id, 'held');
  await expectNotification(page, id, 'held');
  const anon = await browser.newPage();
  expect((await anon.request.get(`/p/${id}/image`)).status()).toBe(404);
  await anon.close();
  // Still visible to the uploader.
  expect((await page.request.get(`/p/${id}/image`)).status()).toBe(200);
});

test('webhooks without a valid Coop signature are rejected', async ({ request }) => {
  const body = JSON.stringify({ item: { id: 'p_x', typeId: 'x' }, action: { id: 'x' }, custom: { effect: 'approve' }, policies: [] });
  const r1 = await request.post('/webhooks/coop/action', { data: body, headers: { 'content-type': 'application/json' } });
  expect(r1.status()).toBe(401);
  const r2 = await request.post('/webhooks/coop/action', { data: body, headers: { 'content-type': 'application/json', 'coop-signature': Buffer.from('nope').toString('base64') } });
  expect(r2.status()).toBe(401);
});

test('repeat offender: Coop user strikes from 3 blocked uploads suspend the account', async ({ page }) => {
  await signup(page, 'strikes');
  const ids = [];
  for (const file of [images.knownBad(), images.knownBadAltered(), images.knownBad()]) {
    ids.push(await upload(page, file, 'again'));
  }
  // Each Coop "Remove photo" (applyUserStrikes) adds a strike; the 3-strike threshold fires
  // "Suspend uploader" against the user item.
  await expectNotification(page, null, 'suspended', 60_000);
  await page.goto('/upload');
  await expect(page.getByTestId('upload-suspended')).toBeVisible();
  await expect(page.getByTestId('suspended-badge')).toBeVisible();
});
