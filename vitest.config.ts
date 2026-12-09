import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@tskit/core': src('core'),
      '@tskit/media': src('media'),
      '@tskit/express': src('express'),
      '@tskit/ui': src('ui'),
      '@tskit/testing': src('testing'),
      '@tskit/kysely': src('kysely'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    globalSetup: ['./vitest.setup.ts'],
  },
});
