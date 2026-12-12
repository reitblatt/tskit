import { exampleConfig } from '@tskit-examples/shared/playwright';

export default exampleConfig({
  dir: import.meta.dirname,
  name: 'nestjs',
  build: 'pnpm run build',
  start: 'node --env-file-if-exists=.env dist/main.js',
  // Its own BullMQ prefix, so a development server's worker never takes the suite's jobs.
  reset: 'node scripts/reset-queue.js',
  env: { REDIS_PREFIX: 'tskit-nestjs-e2e' },
});
