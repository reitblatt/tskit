// `pnpm start`: the production server (`vite build` writes build/, adapter-node), with this app's
// defaults for adapter-node's environment variables.
import { existsSync } from 'node:fs';

import { MAX_IMAGE_BYTES } from '@tskit-examples/shared/app';
import { framework } from '@tskit-examples/shared/frameworks';

// Real environment variables win over .env.
if (existsSync('.env')) process.loadEnvFile('.env');
process.env.PORT ??= String(framework('sveltekit').port);
process.env.APP_URL ??= `http://localhost:${process.env.PORT}`;
// adapter-node takes the request's origin from ORIGIN (else https://<host>); SvelteKit's CSRF check
// rejects form posts whose Origin header doesn't match it.
process.env.ORIGIN ??= process.env.APP_URL;
// Multipart posts carry an image of up to MAX_IMAGE_BYTES, and Coop's webhook up to 1 MB
// (adapter-node's default limit is 512 kB).
process.env.BODY_SIZE_LIMIT ??= String(MAX_IMAGE_BYTES + 1024 * 1024);

await import('./build/index.js');
