// Image posts: the upload gate (HMA), Coop's image and text rules, strikes. No moderator involved.
import { expect, test } from '@playwright/test';

import { createPost, debugItem, expectMyStatus, expectNotificationKind, expectWebhook, images, mod, newUser, post, runId } from './helpers.js';

test('benign image post is published and publicly visible; no rule matches', async ({ browser, request }) => {
  const { page } = await newUser(browser, 'benign');
  const id = await createPost(page, { title: 'Sunset', body: `sunset ${runId()}`, image: images.unique() });
  await expect(page.getByTestId('flash')).toHaveText('Post published.');
  await expectMyStatus(page, id, 'published', 5_000);

  const anon = await browser.newPage();
  await anon.goto('/');
  await expect(anon.locator(`[data-testid=feed-post][data-id="${id}"]`)).toBeVisible();
  expect((await anon.request.get(`/posts/${id}/image`)).status()).toBe(200);
  await anon.close();

  // The gate checked it and let it through. Coop sends no "all clear", so wait until its
  // rule-execution history shows every configured rule evaluated and none matched: only then is
  // "no webhook" a result rather than "not yet".
  const rules = mod.config.rules.map((r) => r.name);
  await expect
    .poll(async () => [...new Set((await mod.ruleExecutions(post(id))).map((e) => e.ruleName))], { timeout: 60_000, intervals: [1000, 2000] })
    .toEqual(expect.arrayContaining(rules));
  expect((await mod.ruleExecutions(post(id))).filter((e) => e.passed && rules.includes(e.ruleName))).toEqual([]);
  const debug = await debugItem(request, post(id));
  expect(debug).toMatchObject({ status: 'published', gate: { verdict: 'allow', banks: [] } });
  expect(debug.webhooks.filter((w) => w.rules.some((r) => rules.includes(r)))).toEqual([]);
});

for (const [label, file] of [
  ['exact copy', images.knownBad],
  ['slightly altered copy (brightness, noise, JPEG re-encode)', images.knownBadAltered],
]) {
  test(`known-bad bank match is blocked before publishing: ${label}`, async ({ browser, request }) => {
    const { page } = await newUser(browser, 'kb');
    const id = await createPost(page, { title: 'Picture', body: 'just a picture', image: file() });
    // Blocked synchronously by the upload gate: never visible to anyone else.
    await expect(page.getByTestId('flash')).toHaveText('Your post was not published: its image matches an image that is not allowed.');
    await expectMyStatus(page, id, 'blocked', 1_000);
    await expectNotificationKind(page, id, 'gate:block', 1_000);
    expect((await debugItem(request, post(id))).gate).toMatchObject({ verdict: 'block', banks: ['knownBad'] });
    const anon = await browser.newPage();
    expect((await anon.request.get(`/posts/${id}/image`)).status()).toBe(404);
    expect((await anon.request.get(`/posts/${id}`)).status()).toBe(404);
    await anon.close();
    // Coop independently matched the same bank (its rule fired Remove). That records the
    // enforcement the author can appeal, leaves the post blocked, and doesn't notify twice.
    await expectWebhook(request, post(id), { kind: 'action:remove', outcome: 'applied remove; owner already notified by the gate' });
    await expectMyStatus(page, id, 'blocked', 1_000);
    await page.goto('/notifications');
    await expect(page.locator(`ts-notifications li[data-ref="post:${id}"]`)).toHaveCount(1);
  });
}

test('post-publish takedown: a Coop text rule holds an already-published post', async ({ browser, request }) => {
  const { page } = await newUser(browser, 'caption');
  const id = await createPost(page, { title: 'Camera', body: 'great camera, dm for prices', image: images.unique() });
  // Published immediately (no bank match), then Coop's async rule sends "Hold for review".
  expect(await debugItem(request, post(id))).toMatchObject({ gate: { verdict: 'allow' } });
  await expectMyStatus(page, id, 'held');
  await expectNotificationKind(page, id, 'hold');
  const anon = await browser.newPage();
  expect((await anon.request.get(`/posts/${id}/image`)).status()).toBe(404);
  await anon.goto(`/posts/${id}`);
  await expect(anon.getByTestId('not-available')).toBeVisible();
  await anon.close();
  // Still visible to its author.
  expect((await page.request.get(`/posts/${id}/image`)).status()).toBe(200);
  await page.goto(`/posts/${id}`);
  await expect(page.getByTestId('post')).toHaveAttribute('data-status', 'held');
});

test('repeat offender: Coop user strikes from 3 blocked uploads suspend the account', async ({ browser, request }) => {
  const { page } = await newUser(browser, 'strikes');
  // Each Coop "Remove content" (strikes) adds a strike; the 3-strike threshold fires "Suspend user"
  // against the user item. Coop checks the threshold against the count it read before adding the
  // strike, so strikes recorded at the same time can all miss it
  // (docs/upstream-issues/R12-coop-user-strike-threshold-race.md): upload the next image only once
  // Coop has recorded the previous strike. Upload them back to back once R12 is fixed.
  let author;
  for (const [i, file] of [images.knownBad, images.knownBadAltered, images.knownBad].entries()) {
    const id = await createPost(page, { title: 'Again', body: 'again', image: file() });
    if (!author) {
      const { owner } = await debugItem(request, post(id));
      expect(owner).toBeTruthy();
      author = { entity: 'user', id: String(owner) };
    }
    await expect.poll(() => mod.userStrikeCount(author), { timeout: 60_000, intervals: [1000, 2000] }).toBe(i + 1);
  }
  await expectNotificationKind(page, null, 'suspend', 60_000);
  await page.goto('/');
  await expect(page.getByTestId('posting-suspended')).toBeVisible();
  await expect(page.getByTestId('suspended-badge')).toBeVisible();
});
