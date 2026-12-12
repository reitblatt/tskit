import { reactRouter } from '@react-router/dev/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  environments: {
    ssr: {
      build: { rollupOptions: { input: './server/app.ts' } },
      // The workspace's tskit packages run as they are: @tskit/ui serves its bundle from its own directory.
      resolve: { external: ['@tskit/core', '@tskit/media', '@tskit/ui', '@tskit-examples/shared'] },
    },
  },
  plugins: [reactRouter()],
});
