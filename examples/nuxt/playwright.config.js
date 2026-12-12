import { exampleConfig } from '@tskit-examples/shared/playwright';

export default exampleConfig({ dir: import.meta.dirname, name: 'nuxt', build: 'pnpm run build', start: 'pnpm start' });
