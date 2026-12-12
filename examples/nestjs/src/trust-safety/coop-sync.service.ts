import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { EntityRef } from '@tskit/core';
import type { Job, Queue } from 'bullmq';
import type { DataSource, EntityManager, EntitySubscriberInterface, QueryRunner, TransactionCommitEvent, TransactionRollbackEvent } from 'typeorm';

import { TRUST_SAFETY, type TrustSafety } from './trust-safety.token.js';

export const SYNC_QUEUE = 'tskit-sync';

type SyncJob = { entity: string; id: string };

/**
 * Sends new versions of users, posts and comments to Coop through the BullMQ queue `tskit-sync`.
 * Every write path calls `queue(ref, { tx })` in its transaction; the jobs are added once that
 * transaction commits (a TypeORM subscriber), so the worker loads the committed row.
 *
 * Redis can't join the Postgres transaction: a crash between the commit and the add loses the sync
 * until the item's next write. `ts.enqueueSync(ref, { tx })` with tskit's poller closes that window.
 *
 * Nothing waits for the add: TypeORM holds the transaction's connection until its commit subscribers
 * return, and while Redis is down an add waits for it to come back (`maxRetriesPerRequest: null`).
 * Writes keep working then; their adds wait in ioredis's offline queue (memory grows with the writes
 * made during the outage) and reach Redis once it is back, but only if this process is still
 * running: they are lost if it stops first.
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
    this.add(ref);
  }

  afterTransactionCommit({ queryRunner }: TransactionCommitEvent): void {
    const refs = this.pending.get(queryRunner);
    if (!refs) return;
    this.pending.delete(queryRunner);
    for (const ref of refs) this.add(ref);
  }

  afterTransactionRollback({ queryRunner }: TransactionRollbackEvent): void {
    this.pending.delete(queryRunner);
  }

  // One active job per item, and the latest request kept for after it: a sync that loaded before an
  // edit is always followed by one that sees it. Not awaited (see above); the write has committed, so
  // a failed add is only logged.
  private add(ref: EntityRef): void {
    const id = `${ref.entity}:${ref.id}`;
    this.syncQueue
      .add('sync', { entity: ref.entity, id: ref.id }, { deduplication: { id, keepLastIfActive: true } })
      .catch((e) => this.logger.error(`could not queue the sync of ${id}`, e));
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
