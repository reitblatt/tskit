import { exampleConfig } from '@tskit-examples/shared/playwright';

export default exampleConfig({
  dir: import.meta.dirname,
  name: 'hono',
  start: 'node --env-file-if-exists=.env src/server.js',
  // SQLite: one process owns the database file, so no web-only second instance.
  databaseUrl: '.data/e2e/app.sqlite',
  secondInstance: false,
});
