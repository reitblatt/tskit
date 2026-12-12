// Validates and casts the environment. `.env` (written by `pnpm provision`) is loaded from the app
// root, or from ENV_PATH (the production build sets it to the example's directory); variables
// already in the environment win over it.
import { Env } from '@adonisjs/core/env'
import { requireSecret } from '@tskit-examples/shared/app'
import { databaseUrl, framework } from '@tskit-examples/shared/frameworks'

const env = await Env.create(new URL('../', import.meta.url), {
  NODE_ENV: Env.schema.enum.optional(['development', 'production', 'test'] as const),
  PORT: Env.schema.number.optional(),
  HOST: Env.schema.string.optional({ format: 'host' }),
  APP_URL: Env.schema.string.optional({ format: 'url', tld: false }),
  LOG_LEVEL: Env.schema.string.optional(),
  DATABASE_URL: Env.schema.string.optional(),
  DATA_DIR: Env.schema.string.optional(),
  MEDIA_BASE_URL: Env.schema.string.optional({ format: 'url', tld: false }),
  SESSION_SECRET: Env.schema.string(),
  MEDIA_URL_SECRET: Env.schema.string(),
  RUN_WORKER: Env.schema.boolean.optional(),
  ENABLE_DEBUG_ROUTES: Env.schema.boolean.optional(),
})

// 32+ characters: a known default would let anyone forge sessions or media URLs.
requireSecret('SESSION_SECRET')
requireSecret('MEDIA_URL_SECRET')

// The HTTP server reads PORT and HOST from process.env. All interfaces by default: HMA's Docker
// container fetches media from the host's bridge address.
const port = env.get('PORT', framework('adonisjs').port)
process.env.PORT = String(port)
process.env.HOST = env.get('HOST', '0.0.0.0')

export default env

export const appUrl = env.get('APP_URL', `http://localhost:${port}`).replace(/\/$/, '')
export const dbUrl = env.get('DATABASE_URL', databaseUrl('adonisjs'))
/** RUN_WORKER=0: a web-only process; another process runs the sync worker and tskit's poller. */
export const runWorker = env.get('RUN_WORKER', true)
