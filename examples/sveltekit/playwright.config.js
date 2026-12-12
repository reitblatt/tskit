import { exampleConfig } from '@tskit-examples/shared/playwright';

export default exampleConfig({ dir: import.meta.dirname, name: 'sveltekit', build: 'pnpm run build', start: 'node start.js' });
