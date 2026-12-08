// The Coop moderator, deciding in Coop's real review console (http://localhost:3000).
import { resolve } from 'node:path';

import { Moderator } from '@tskit/testing';

export const mod = await Moderator.fromConfig(resolve(import.meta.dirname, '..', '..', 'tskit.config.js'));

/** A logged-in Coop review console page. */
export async function consolePage(browser) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
  const page = await context.newPage();
  await mod.loginConsole(page);
  return page;
}
