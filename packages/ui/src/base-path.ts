/**
 * `basePath` as a request's `url.pathname` spells it: one leading slash, no trailing one,
 * percent-encoded; `''` for the root. Throws for a base no request path can match (`?`, `#`, dot
 * segments, `\`). A copy of `normalizeBasePath` from `@tskit/core`, which `@tskit/ui` doesn't
 * depend on: keep the two identical (packages/ui/test/serve.test.ts compares them).
 */
export function normalizeBasePath(basePath = '/tskit'): string {
  const trimmed = basePath.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  const url = new URL(`http://x/${trimmed}`);
  if (url.search || url.hash || url.pathname.split('/').length !== trimmed.split('/').length + 1) {
    throw new TypeError(`basePath ${JSON.stringify(basePath)} can't match a request path`);
  }
  return url.pathname;
}
