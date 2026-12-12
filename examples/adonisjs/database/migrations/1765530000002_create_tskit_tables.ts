import { readFile } from 'node:fs/promises'

import { BaseSchema } from '@adonisjs/lucid/schema'

// tskit's tables, from `tskit migrations sql --dialect postgres --out database/tskit`. A later
// tskit release adds files there (`--since 0001_init`) and a migration like this one per file.
export default class extends BaseSchema {
  async up() {
    this.schema.raw(await readFile(new URL('../tskit/tskit_0001_init.sql', import.meta.url), 'utf8'))
  }

  async down() {
    for (const table of ['notifications', 'appeals', 'reports', 'enforcements', 'webhook_events', 'items', 'migrations']) {
      this.schema.dropTableIfExists(`tskit_${table}`)
    }
  }
}
