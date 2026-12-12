import { dbUrl } from '#start/env'
import { defineConfig } from '@adonisjs/lucid'

const url = new URL(dbUrl)

export default defineConfig({
  connection: 'postgres',
  connections: {
    postgres: {
      client: 'pg',
      // Fields rather than a connection string: `db:create` swaps `database` for the maintenance one.
      connection: {
        host: url.hostname,
        port: Number(url.port || 5432),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: decodeURIComponent(url.pathname.slice(1)),
      },
      pool: { min: 0, max: 10 },
      migrations: { naturalSort: true, paths: ['database/migrations'] },
      // database/schema.ts: the app's tables only (the models extend these classes).
      schemaGeneration: {
        excludeTables: ['queue_jobs', 'queue_schedules', ...['appeals', 'enforcements', 'items', 'migrations', 'notifications', 'reports', 'webhook_events'].map((t) => `tskit_${t}`)],
      },
    },
  },
})
