// Unstyled-but-tidy defaults. Zero specificity (`:where`) so any app rule wins; tune with
// the custom properties, or turn them off with <meta name="tskit-styles" content="off">.
export const DEFAULT_CSS = `
:where(ts-report-button, ts-appeal-form, ts-moderation-notice, ts-notifications, ts-my-reports, ts-upload-status, ts-suspended-banner) {
  --ts-accent: #2557a7;
  --ts-border: #d6d9e0;
  --ts-muted: #667085;
  --ts-danger: #b42318;
  --ts-radius: 8px;
  --ts-gap: 8px;
  --ts-banner-bg: #fff4e5;
  --ts-banner-border: #f0c27b;
  --ts-notice-bg: #f6f6f7;
  font: inherit;
}
:where(ts-report-button, ts-moderation-notice, ts-upload-status) { display: inline-block; }
:where(ts-appeal-form, ts-notifications, ts-my-reports, ts-suspended-banner) { display: block; }
:where([hidden]) { display: none !important; }
:where(.ts-button) { font: inherit; cursor: pointer; background: none; border: 1px solid var(--ts-border); border-radius: var(--ts-radius); padding: 2px 10px; color: var(--ts-accent); }
:where(.ts-report-trigger) { border: none; padding: 0; }
:where(.ts-primary) { background: var(--ts-accent); border-color: var(--ts-accent); color: #fff; }
:where(.ts-button:focus-visible) { outline: 2px solid var(--ts-accent); outline-offset: 2px; }
:where(.ts-dialog) { border: 1px solid var(--ts-border); border-radius: var(--ts-radius); padding: 16px 20px; max-width: min(480px, 92vw); }
:where(.ts-dialog::backdrop) { background: rgb(0 0 0 / 0.25); }
:where(.ts-heading) { font-size: 1.1em; margin: 0 0 var(--ts-gap); }
:where(.ts-form .ts-field) { display: flex; flex-direction: column; gap: 4px; margin: var(--ts-gap) 0; }
:where(.ts-form select, .ts-form textarea) { font: inherit; padding: 6px; border: 1px solid var(--ts-border); border-radius: calc(var(--ts-radius) / 2); }
:where(.ts-form textarea) { min-height: 70px; }
:where(.ts-actions) { display: flex; gap: var(--ts-gap); margin-top: var(--ts-gap); }
:where(.ts-error) { color: var(--ts-danger); margin: 4px 0; }
:where(.ts-status:empty) { display: none; }
:where(.ts-status) { color: var(--ts-muted); margin: 4px 0; }
:where(.ts-list) { list-style: none; margin: 0; padding: 0; }
:where(.ts-item) { border: 1px solid var(--ts-border); border-radius: var(--ts-radius); padding: 10px 14px; margin: var(--ts-gap) 0; }
:where(.ts-time, .ts-empty, .ts-note) { color: var(--ts-muted); font-size: 0.9em; }
:where(.ts-banner) { background: var(--ts-banner-bg); border: 1px solid var(--ts-banner-border); border-radius: var(--ts-radius); padding: 10px 14px; margin: var(--ts-gap) 0; }
:where(.ts-notice) { background: var(--ts-notice-bg); color: var(--ts-muted); font-style: italic; border-radius: var(--ts-radius); padding: 6px 10px; margin: 0; }
`;

export function ensureStyles(doc: Document = document): void {
  if (doc.querySelector('style[data-tskit]') || doc.querySelector('meta[name="tskit-styles"][content="off"]')) return;
  const style = doc.createElement('style');
  style.dataset.tskit = '';
  style.textContent = DEFAULT_CSS;
  doc.head.prepend(style);
}
