import { exampleConfig } from '@tskit-examples/shared/playwright';

export default exampleConfig({ dir: import.meta.dirname, name: 'fastify', start: 'node --env-file-if-exists=.env src/server.js' });
