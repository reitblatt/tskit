// @tskit/ui, loaded by Node rather than bundled: it finds its browser bundle (`uiDir`) next to its
// own module, a `new URL('../dist/', import.meta.url)` that Turbopack would rewrite. Next.js
// leaves packages in `serverExternalPackages` to Node only when they resolve into node_modules,
// which a workspace package doesn't.
const ui: typeof import('@tskit/ui') = await import(/* turbopackIgnore: true */ '@tskit/ui');

export const { elementHtml, moderationNoticeHtml, reportButtonHtml, suspendedBannerHtml, uiDir, uploadStatusHtml } = ui;
