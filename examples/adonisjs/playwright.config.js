import { exampleConfig } from '@tskit-examples/shared/playwright';

export default exampleConfig({
  dir: import.meta.dirname,
  name: 'adonisjs',
  build: 'node ace build',
  start: 'pnpm start',
});
