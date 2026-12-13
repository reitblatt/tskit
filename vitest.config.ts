import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const src = (pkg: string, file = 'index') => fileURLToPath(new URL(`./packages/${pkg}/src/${file}.ts`, import.meta.url));
const pkg = (name: string, replacement: string) => ({ find: new RegExp(`^${name}$`), replacement });

export default defineConfig({
  resolve: {
    alias: [
      pkg('@tskit/core', src('core')),
      pkg('@tskit/media', src('media')),
      pkg('@tskit/express', src('express')),
      pkg('@tskit/adonisjs', src('adonisjs')),
      pkg('@tskit/adonisjs/bodyparser_middleware', src('adonisjs', 'bodyparser_middleware')),
      pkg('@tskit/ui', src('ui')),
      pkg('@tskit/ui/html', src('ui', 'html')),
      // Built (vitest.setup.ts builds it): it imports dist/bundle.js, which the build writes after tsc.
      pkg('@tskit/ui/serve', fileURLToPath(new URL('./packages/ui/dist/serve.js', import.meta.url))),
      pkg('@tskit/testing', src('testing')),
      pkg('@tskit/kysely', src('kysely')),
    ],
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    globalSetup: ['./vitest.setup.ts'],
  },
});
