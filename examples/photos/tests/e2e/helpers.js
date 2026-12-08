import { expect } from '@playwright/test';
import { Moderator } from '@tskit/testing';
import crypto from 'node:crypto';
import { resolve } from 'node:path';

import { alter, highContrast, renderPattern, toJpeg, toPng } from '../../scripts/images.js';
import seeds from '../../scripts/seed-images.json' with { type: 'json' };

export const runId = () => crypto.randomBytes(4).toString('hex');
export const photo = (id) => ({ entity: 'photo', id });

// ---------------------------------------------------------------- images
const uniqueImage = (tag) => highContrast(renderPattern(`unique/${tag}`), `unique/${tag}`);
export const images = {
  // High-contrast, so HMA always gets a PDQ hash and the gate's verdict is about banks, not hashing.
  unique: (tag = runId()) => ({ name: `${tag}.png`, mimeType: 'image/png', buffer: toPng(uniqueImage(tag)) }),
  uniqueAltered: (tag) => ({ name: `${tag}-alt.jpg`, mimeType: 'image/jpeg', buffer: toJpeg(alter(uniqueImage(tag), 7)) }),
  knownBad: () => ({ name: 'kb.png', mimeType: 'image/png', buffer: toPng(renderPattern(seeds['known-bad-1'])) }),
  knownBadAltered: () => ({ name: 'kb-alt.jpg', mimeType: 'image/jpeg', buffer: toJpeg(alter(renderPattern(seeds['known-bad-1']), 3)) }),
  needsReview: () => ({ name: 'nr.png', mimeType: 'image/png', buffer: toPng(renderPattern(seeds['needs-review-1'])) }),
};

// ---------------------------------------------------------------- app (as an end user)
export async function signup(page, prefix = 'user') {
  const username = `${prefix}_${runId()}`;
  await page.goto('/signup');
  await page.fill('input[name=username]', username);
  await page.fill('input[name=password]', 'pw-' + username);
  await page.click('button:has-text("Sign up")');
  await expect(page.getByTestId('whoami')).toContainText(username);
  return username;
}

/** Uploads through the real form; returns the new photo id. */
export async function upload(page, file, caption = '') {
  await page.goto('/upload');
  await page.setInputFiles('input[name=image]', file);
  await page.fill('textarea[name=caption]', caption);
  await page.click('[data-testid=upload-submit]');
  await page.waitForURL(/\/me/);
  return page.getByTestId('my-photo').first().getAttribute('data-photo-id');
}

export const myPhoto = (page, id) => page.locator(`[data-testid=my-photo][data-photo-id="${id}"]`);

export async function expectMyStatus(page, photoId, status, timeout = 60_000) {
  await expect(async () => {
    await page.goto('/me');
    await expect(myPhoto(page, photoId)).toHaveAttribute('data-status', status, { timeout: 1000 });
  }).toPass({ timeout, intervals: [1000, 2000] });
}

/** Exactly one notification of `kind` about the photo (or, with `photoId` null, of that kind at all). */
export async function expectNotification(page, photoId, kind, timeout = 30_000) {
  const ref = photoId ? `[data-ref="photo:${photoId}"]` : '';
  await expect(async () => {
    await page.goto('/notifications');
    await expect(page.locator(`ts-notifications li[data-kind="${kind}"]${ref}`)).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout });
}

/** The app's row, the upload gate's result and the Coop webhooks received for a photo (debug route). */
export async function photoDebug(request, photoId) {
  return (await request.get(`/debug/photos/${photoId}`)).json();
}

/** Waits for a processed webhook about the photo, e.g. `{ kind: 'action:remove', outcome: /^applied/ }`. */
export async function expectWebhook(request, photoId, { kind, outcome }, timeout = 60_000) {
  await expect(async () => {
    const { webhooks } = await photoDebug(request, photoId);
    expect(webhooks.some((w) => w.kind === kind && !w.error && (outcome instanceof RegExp ? outcome.test(w.outcome) : w.outcome === outcome))).toBe(true);
  }).toPass({ timeout, intervals: [1000, 2000] });
}

// ---------------------------------------------------------------- Coop (as a moderator)
export const mod = await Moderator.fromConfig(resolve(import.meta.dirname, '..', '..', 'tskit.config.js'));

/** A logged-in page on Coop's review console. */
export async function consolePage(browser) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  await mod.loginConsole(page);
  return page;
}
