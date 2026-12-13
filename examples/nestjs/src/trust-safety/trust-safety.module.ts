import { BullModule } from '@nestjs/bullmq';
import { type BeforeApplicationShutdown, Global, Inject, Module } from '@nestjs/common';
import { TskitModule } from '@tskit/nestjs';

import { env } from '../env.js';
import { CoopSync, CoopSyncProcessor, SYNC_QUEUE } from './coop-sync.service.js';
import { MediaController } from './media.controller.js';
import { MediaStore } from './media-store.service.js';
import { trustSafetyProvider } from './trust-safety.provider.js';
import { TRUST_SAFETY, type TrustSafety } from './trust-safety.token.js';

/** tskit, its /tskit routes (`@tskit/nestjs`), the BullMQ queue that sends items to Coop and media files. */
@Global()
@Module({
  imports: [
    BullModule.registerQueue({
      name: SYNC_QUEUE,
      defaultJobOptions: { attempts: 100, backoff: { type: 'custom' }, removeOnComplete: true, removeOnFail: { age: 7 * 24 * 3600 } },
    }),
    // POST /tskit/webhook, /tskit/api/* and /tskit/ui/*. They read their own bodies (main.ts turns
    // Nest's parsers off); `req.user` is the session's (SessionMiddleware).
    TskitModule.forRootAsync({
      inject: [TRUST_SAFETY],
      useFactory: (ts: TrustSafety) => ({ trustSafety: ts, getUser: (req) => req.user && { id: req.user.id } }),
    }),
  ],
  controllers: [MediaController],
  // Web-only processes (RUN_WORKER=0) queue syncs; the worker process sends them.
  providers: [trustSafetyProvider, CoopSync, MediaStore, ...(env.worker ? [CoopSyncProcessor] : [])],
  exports: [trustSafetyProvider, CoopSync, MediaStore],
})
export class TrustSafetyModule implements BeforeApplicationShutdown {
  constructor(@Inject(TRUST_SAFETY) private readonly ts: TrustSafety) {}

  // After the HTTP server (main.ts) and the BullMQ worker have stopped, before the database closes:
  // stops tskit's poller once its in-flight sends finish (claims of sends cut short expire on their own).
  beforeApplicationShutdown() {
    return this.ts.close();
  }
}
