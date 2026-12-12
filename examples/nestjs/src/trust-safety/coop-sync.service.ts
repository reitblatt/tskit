import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { EntityRef } from '@tskit/core';
import type { Job, Queue } from 'bullmq';
import type { DataSource, EntityManager, EntitySubscriberInterface, QueryRunner, TransactionCommitEvent, TransactionRollbackEvent } from 'typeorm';

import { TRUST_SAFETY, type TrustSafety } from './trust-safety.provider.js';

export const SYNC_QUEUE = 'tskit-sync';

type SyncJob = { entity: string; id: string };

/**
 * Sends new versions of users, posts and comments to Coop through the BullMQ queue `tskit-sync`.
 * Every write path calls `queue(ref, { tx })` in its transaction; the jobs are added once that
 * transaction commits (a TypeORM subscriber), so the worker loads the committed row.
 *
 * Redis can't join the Postgres transaction: a crash between the commit and the add loses the sync
 * until the item's next write. `ts.enqueueSync(ref, { tx })` with tskit's poller closes that window.
 */
@Injectable()
export class CoopSync implements EntitySubscriberInterface {
  private readonly logger = new Logger(CoopSync.name);
  private readonly pending = new WeakMap<QueryRunner, EntityRef[]>();

  constructor(
    @InjectQueue(SYNC_QUEUE) private readonly syncQueue: Queue<SyncJob>,
    @InjectDataSource() dataSource: DataSource,
  ) {
    dataSource.subscribers.push(this);
  }

  /** Queues a sync of `ref`: after `tx` commits, or now without a transaction. */
  async queue(ref: EntityRef, { tx }: { tx?: EntityManager } = {}): Promise<void> {
    const qr = tx?.queryRunner;
    if (qr?.isTransactionActive) {
      this.pending.set(qr, [...(this.pending.get(qr) ?? []), ref]);
      return;
    }
    await this.add(ref);
  }

  async afterTransactionCommit({ queryRunner }: TransactionCommitEvent): Promise<void> {
    const refs = this.pending.get(queryRunner);
    if (!refs) return;
    this.pending.delete(queryRunner);
    for (const ref of refs) {
      // The write has committed: a failed add must not turn the request into an error.
      await this.add(ref).catch((e) => this.logger.error(`could not queue the sync of ${ref.entity}:${ref.id}`, e));
    }
  }

  afterTransactionRollback({ queryRunner }: TransactionRollbackEvent): void {
    this.pending.delete(queryRunner);
  }

  // One active job per item, and the latest request kept for after it: a sync that loaded before an
  // edit is always followed by one that sees it.
  private add(ref: EntityRef) {
    const id = `${ref.entity}:${ref.id}`;
    return this.syncQueue.add('sync', { entity: ref.entity, id: ref.id }, { deduplication: { id, keepLastIfActive: true } });
  }
}

/** The worker: loads the item's current version and sends it. A throw retries the job with backoff. */
@Processor(SYNC_QUEUE, {
  concurrency: 4,
  // 1 s, 2 s, 4 s, … capped at 10 min: about 16 hours over the queue's 100 attempts.
  settings: { backoffStrategy: (attemptsMade: number) => Math.min(1000 * 2 ** (attemptsMade - 1), 600_000) },
})
export class CoopSyncProcessor extends WorkerHost {
  constructor(@Inject(TRUST_SAFETY) private readonly ts: TrustSafety) {
    super();
  }

  async process(job: Job<SyncJob>): Promise<void> {
    await this.ts.syncItem(this.ts.ref(job.data.entity, job.data.id));
  }
}
