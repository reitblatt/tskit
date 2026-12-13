// ../fixture.ts copies this app into TSKIT_FIXTURE_OUT/app and runs `vite build` there (so the
// files Vite and SvelteKit write next to the app stay out of the source tree), with `paths.base`
// TSKIT_FIXTURE_BASE ('' by default). TSKIT_PACKAGE_DIR is packages/sveltekit.
import { join } from 'node:path';

import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const out = process.env.TSKIT_FIXTURE_OUT;
const base = process.env.TSKIT_FIXTURE_BASE ?? '';
const pkg = (name, path) => ({ find: new RegExp(`^${name}$`), replacement: join(process.env.TSKIT_PACKAGE_DIR, path) });

export default defineConfig({
  logLevel: 'error',
  // Vite's cache (and its lock) per build, so builds can overlap.
  cacheDir: join(out, 'vite'),
  define: { __TSKIT_BASE__: JSON.stringify(`${base}/tskit`) },
  plugins: [sveltekit({ outDir: join(out, 'kit'), paths: { base } })],
  resolve: {
    alias: [
      pkg('@tskit/sveltekit', 'src/index.ts'),
      pkg('@tskit/core', '../core/src/index.ts'),
      // Built, as in the root vitest.config.ts (vitest.setup.ts builds it).
      pkg('@tskit/ui/serve', '../ui/dist/serve.js'),
      pkg('@tskit/ui/html', '../ui/dist/html.js'),
    ],
  },
});
