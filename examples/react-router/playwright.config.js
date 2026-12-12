import { exampleConfig } from '@tskit-examples/shared/playwright';

export default exampleConfig({
  dir: import.meta.dirname,
  name: 'react-router',
  build: 'pnpm run build',
  start: 'NODE_ENV=production node --env-file-if-exists=.env server.js',
});
