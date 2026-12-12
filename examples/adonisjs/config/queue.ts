import app from '@adonisjs/core/services/app'
import { defineConfig, drivers } from '@adonisjs/queue'

// The database driver: jobs live in the app's Postgres (Lucid's connection), so a write and the
// job that sends it to Coop commit together (app/jobs/sync_to_coop.ts).
export default defineConfig({
  default: 'database',
  adapters: {
    database: drivers.database(),
  },
  worker: {
    concurrency: 4,
    // The poll interval: a new item reaches Coop soon after the write that queued it.
    idleDelay: '500ms',
  },
  locations: [app.makePath('app/jobs/**/*.{ts,js}')],
})
