import { exampleConfig } from '@tskit-examples/shared/playwright';

export default exampleConfig({ dir: import.meta.dirname, name: 'nextjs', build: 'pnpm build', start: 'pnpm start' });
