// What tsc emits as dist/bundle.js: scripts/embed-bundle.js replaces it, after tsc, with the
// browser bundle by file name. `null` means tsc ran without it, and `serveUi` says so.
const files: Record<string, { etag: string; body: string }> | null = null;
export default files;
