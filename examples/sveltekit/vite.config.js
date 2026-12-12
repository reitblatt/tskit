import { existsSync } from 'node:fs';

import { framework } from '@tskit-examples/shared/frameworks';
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// `vite dev`: the server code (and tskit.config.js) reads process.env, so .env goes there too.
// Real environment variables win over it. `pnpm start` loads it in start.js.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  plugins: [sveltekit({ adapter: adapter() })],
  server: { port: Number(process.env.PORT ?? framework('sveltekit').port), strictPort: true, host: true },
});
