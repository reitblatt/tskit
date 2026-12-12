import app from '@adonisjs/core/services/app'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { exponentialBackoff, Job } from '@adonisjs/queue'
import { knex } from '@adonisjs/queue/drivers/knex_adapter'
import type { JobOptions } from '@adonisjs/queue/types'
import type { EntityRef } from '@tskit/core'


/**
 * Sends an item's current version to Coop. The job carries only the ref and loads at send time,
 * so duplicates are harmless. Retried with backoff (up to 10 minutes apart) for about 16 hours.
 * `tskit doctor` shows items whose syncs keep failing.
 */
export default class SyncToCoop extends Job<{ entity: string; id: string }> {
  static options: JobOptions = {
    name: 'SyncToCoop',
    maxRetries: 100,
    retry: { backoff: exponentialBackoff({ baseDelay: '1s', maxDelay: '10m' }) },
    removeOnFail: { age: '7d' },
  }

  async execute() {
    // From the container, not #services/trust_safety: tskit's effects import this file.
    const ts = await app.container.make('tskit')
    await ts.syncItem(ts.ref(this.payload.entity, this.payload.id))
  }
}

/**
 * The app's one call site for "send this item to Coop once the write commits": every write path
 * calls it inside its Lucid transaction, so the job commits or rolls back with the write.
 */
export const syncToCoop = (trx: TransactionClientContract, ref: EntityRef) =>
  SyncToCoop.dispatch({ entity: ref.entity, id: ref.id }).with(knex(trx.knexClient))
