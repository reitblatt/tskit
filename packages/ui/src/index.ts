// Node entry: the HTML helpers (also at `@tskit/ui/html`, without Node APIs) and `uiDir`.
import { fileURLToPath } from 'node:url';

export * from './html.js';

/**
 * Directory holding the browser bundle (`elements.js` and its imports), for static file servers
 * such as `express.static`. Found next to this module, so it breaks when a bundler moves the module:
 * there, serve the bundle with `createUiServer` from `@tskit/ui/serve`.
 */
export const uiDir = fileURLToPath(new URL('../dist/', import.meta.url));
