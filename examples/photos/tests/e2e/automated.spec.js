// Automated outcomes: no moderator involved.
import { test, expect } from '@playwright/test';
import { signup, upload, images, expectMyStatus, expectNotification, expectWebhook, photoDebug, runId, mod, photo } from './helpers.js';

test('benign upload is published and publicly visible', async ({ page, browser, request }) => {
  await signup(page, 'benign');
  const id = await upload(page, images.unique(), `sunset ${runId()}`);
  await expectMyStatus(page, id, 'published', 5_000);

  const anon = await browser.newPage();
  await anon.goto('/');
  await expect(anon.locator(`[data-testid=feed-photo][data-photo-id="${id}"]`)).toBeVisible();
  expect((await anon.request.get(`/p/${id}/image`)).status()).toBe(200);
  await anon.close();

  // The gate checked it and let it through. Coop sends no "all clear", so wait until its
  // rule-execution history shows every configured rule evaluated and none matched: only then
  // is "no webhook" a result rather than "not yet". The org may have rules of its own (sync
  // leaves them alone), so only the configured ones are checked.
  const rules = mod.config.rules.map((r) => r.name);
  await expect
    .poll(async () => [...new Set((await mod.ruleExecutions(photo(id))).map((e) => e.ruleName))], { timeout: 60_000, intervals: [1000, 2000] })
    .toEqual(expect.arrayContaining(rules));
  expect((await mod.ruleExecutions(photo(id))).filter((e) => e.passed && rules.includes(e.ruleName))).toEqual([]);
  const debug = await photoDebug(request, id);
  expect(debug).toMatchObject({ status: 'published', gate: { verdict: 'allow', banks: [] } });
  expect(debug.webhooks.filter((w) => w.rules.some((r) => rules.includes(r)))).toEqual([]);
});

for (const [label, file] of [
  ['exact copy', images.knownBad],
  ['slightly altered copy (brightness, noise, JPEG re-encode)', images.knownBadAltered],
]) {
  test(`known-bad bank match is blocked before publishing: ${label}`, async ({ page, browser, request }) => {
    await signup(page, 'kb');
    const id = await upload(page, file(), 'just a picture');
    // Blocked synchronously by the upload gate: never visible to anyone else.
    await expectMyStatus(page, id, 'blocked', 1_000);
    await expectNotification(page, id, 'gate:block', 1_000);
    expect((await photoDebug(request, id)).gate).toMatchObject({ verdict: 'block', banks: ['knownBad'] });
    const anon = await browser.newPage();
    expect((await anon.request.get(`/p/${id}/image`)).status()).toBe(404);
    await anon.close();
    // Coop independently matched the same bank (its rule fired Remove). That records the
    // enforcement the uploader can appeal, leaves the photo blocked, and doesn't notify twice.
    await expectWebhook(request, id, { kind: 'action:remove', outcome: 'applied remove; owner already notified by the gate' });
    await expectMyStatus(page, id, 'blocked', 1_000);
    await page.goto('/notifications');
    await expect(page.locator(`ts-notifications li[data-ref="photo:${id}"]`)).toHaveCount(1);
  });
}

test('post-publish takedown: a Coop caption rule quarantines an already-published photo', async ({ page, browser, request }) => {
  await signup(page, 'caption');
  const id = await upload(page, images.unique(), 'great camera, dm for prices');
  // Published immediately (no bank match), then Coop's async rule sends "Hold photo for review".
  expect(await photoDebug(request, id)).toMatchObject({ gate: { verdict: 'allow' } });
  await expectMyStatus(page, id, 'held');
  await expectNotification(page, id, 'hold');
  const anon = await browser.newPage();
  expect((await anon.request.get(`/p/${id}/image`)).status()).toBe(404);
  await anon.close();
  // Still visible to the uploader.
  expect((await page.request.get(`/p/${id}/image`)).status()).toBe(200);
});

test('webhooks without a valid Coop signature are rejected', async ({ request }) => {
  const body = JSON.stringify({ item: { id: 'p_x', typeId: 'x' }, action: { id: 'x' }, custom: { tskit: { effect: 'approve' } }, policies: [] });
  const r1 = await request.post('/tskit/webhook', { data: body, headers: { 'content-type': 'application/json' } });
  expect(r1.status()).toBe(401);
  const r2 = await request.post('/tskit/webhook', { data: body, headers: { 'content-type': 'application/json', 'coop-signature': Buffer.from('nope').toString('base64') } });
  expect(r2.status()).toBe(401);
});

test('repeat offender: Coop user strikes from 3 blocked uploads suspend the account', async ({ page, request }) => {
  await signup(page, 'strikes');
  // Each Coop "Remove photo" (applyUserStrikes) adds a strike; the 3-strike threshold fires
  // "Suspend uploader" against the user item. Coop checks the threshold against the count it
  // read before adding the strike, so strikes recorded at the same time can all miss it
  // (docs/upstream-issues/R12-coop-user-strike-threshold-race.md): upload the next photo only
  // once Coop has recorded the previous strike. Upload them back to back once R12 is fixed.
  let user;
  for (const [i, file] of [images.knownBad(), images.knownBadAltered(), images.knownBad()].entries()) {
    const id = await upload(page, file, 'again');
    if (!user) {
      const { owner } = await photoDebug(request, id);
      expect(owner).toBeTruthy();
      user = { entity: 'user', id: String(owner) };
    }
    await expect.poll(() => mod.userStrikeCount(user), { timeout: 60_000, intervals: [1000, 2000] }).toBe(i + 1);
  }
  await expectNotification(page, null, 'suspend', 60_000);
  await page.goto('/upload');
  await expect(page.getByTestId('upload-suspended')).toBeVisible();
  await expect(page.getByTestId('suspended-badge')).toBeVisible();
});
