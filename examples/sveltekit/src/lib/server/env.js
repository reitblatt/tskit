// The app's settings (SPEC section 8). From process.env rather than $env/dynamic/private: the shared
// tskit config and requireSecret read process.env, and start.js / vite.config.js load .env into it.
import { resolve } from 'node:path';

import { databaseUrl, framework } from '@tskit-examples/shared/frameworks';

export const PORT = Number(process.env.PORT ?? framework('sveltekit').port);
export const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
export const DATABASE_URL = process.env.DATABASE_URL ?? databaseUrl('sveltekit');
export const DATA_DIR = resolve(process.env.DATA_DIR ?? '.data');
// RUN_WORKER=0: a web-only process; another process runs tskit's poller.
export const WORKER = process.env.RUN_WORKER !== '0';
export const DEBUG_ROUTES = process.env.ENABLE_DEBUG_ROUTES === '1';
export const MEDIA_BASE_URL = process.env.MEDIA_BASE_URL ?? APP_URL;
