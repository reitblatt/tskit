// Built by ../fixture.ts with `vite build` in this directory, into TSKIT_FIXTURE_OUT.
import { fileURLToPath } from 'node:url';

import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const pkg = (name, path) => ({ find: new RegExp(`^${name}$`), replacement: fileURLToPath(new URL(path, import.meta.url)) });

export default defineConfig({
  logLevel: 'error',
  plugins: [sveltekit({ outDir: process.env.TSKIT_FIXTURE_OUT })],
  resolve: {
    alias: [
      pkg('@tskit/sveltekit', '../../src/index.ts'),
      pkg('@tskit/core', '../../../core/src/index.ts'),
      // Built, as in the root vitest.config.ts (vitest.setup.ts builds it).
      pkg('@tskit/ui/serve', '../../../ui/dist/serve.js'),
    ],
  },
});
