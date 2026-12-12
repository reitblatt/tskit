import { resolve } from 'node:path';

import { framework } from '@tskit-examples/shared/frameworks';

// Read when the server starts (SPEC section 8), not at build time: Nuxt's runtimeConfig would want
// NUXT_-prefixed names.
export const PORT = Number(process.env.PORT ?? framework('nuxt').port);
export const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
export const DATA_DIR = resolve(process.env.DATA_DIR ?? '.data');
/** `RUN_WORKER=0`: web only; another process runs tskit's poller. */
export const WORKER = process.env.RUN_WORKER !== '0';
export const DEBUG_ROUTES = process.env.ENABLE_DEBUG_ROUTES === '1';
