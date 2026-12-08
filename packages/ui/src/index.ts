// Server-side entry: HTML helpers that render the same markup the elements do, wrapped in
// the element tag so the browser upgrades it in place.
import { fileURLToPath } from 'node:url';

import * as markup from './markup.js';

export * from './markup.js';
export { DEFAULT_CSS } from './styles.js';

/** Directory holding the browser bundle (`elements.js` and its imports). */
export const uiDir = fileURLToPath(new URL('../dist/', import.meta.url));

const attrs = (a: Record<string, string | null | undefined | boolean>) =>
  Object.entries(a)
    .filter(([, v]) => v !== undefined && v !== null && v !== false)
    .map(([k, v]) => (v === true ? ` ${k}` : ` ${k}="${markup.esc(v)}"`))
    .join('');

/** `<script type="module">` that registers the elements; `base` is where the router is mounted. */
export function uiScript(base = '/tskit'): string {
  const b = base.replace(/\/$/, '');
  return `<meta name="tskit-base" content="${markup.esc(b)}"><script type="module" src="${markup.esc(b)}/ui/elements.js"></script>`;
}

export function reportButtonHtml(target: string, opts: { label?: string; heading?: string } = {}): string {
  return `<ts-report-button${attrs({ target, label: opts.label, heading: opts.heading })}>${markup.reportButton(opts)}</ts-report-button>`;
}

export function suspendedBannerHtml(me: Pick<markup.MeView, 'active' | 'suspension'> | null, opts: { appealHref?: string } = {}): string {
  const inner = markup.suspendedBanner(me, opts);
  return `<ts-suspended-banner${attrs({ 'appeal-href': opts.appealHref, hidden: !inner })}>${inner}</ts-suspended-banner>`;
}

/** Static notice (no fetch): pass the state the server already knows. */
export function moderationNoticeHtml(status: markup.StatusItem, opts: { appealHref?: string } = {}): string {
  return `<div class="ts-moderation-notice">${markup.moderationNotice(status, opts)}</div>`;
}

export function uploadStatusHtml(status: markup.StatusItem): string {
  return `<ts-upload-status${attrs({ target: status.ref, 'data-state': status.state })}>${markup.uploadStatus(status)}</ts-upload-status>`;
}

/** Elements that load their own data: `<ts-my-reports>`, `<ts-notifications mark-read>`, `<ts-appeal-form>`. */
export function elementHtml(tag: 'ts-my-reports' | 'ts-notifications' | 'ts-appeal-form' | 'ts-moderation-notice', a: Record<string, string | boolean | undefined> = {}): string {
  return `<${tag}${attrs(a)}></${tag}>`;
}
