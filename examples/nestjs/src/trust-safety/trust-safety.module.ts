import { BullModule } from '@nestjs/bullmq';
import { type BeforeApplicationShutdown, Global, Inject, type MiddlewareConsumer, Module, type NestModule, RequestMethod } from '@nestjs/common';
import express from 'express';

import { env } from '../env.js';
import { CoopSync, CoopSyncProcessor, SYNC_QUEUE } from './coop-sync.service.js';
import { MediaStore } from './media-store.service.js';
import { trustSafetyProvider } from './trust-safety.provider.js';
import { TRUST_SAFETY, type TrustSafety } from './trust-safety.token.js';
import { TskitController } from './tskit.controller.js';

/** tskit, the BullMQ queue that sends items to Coop, media files and the /tskit routes. */
@Global()
@Module({
  imports: [
    BullModule.registerQueue({
      name: SYNC_QUEUE,
      defaultJobOptions: { attempts: 100, backoff: { type: 'custom' }, removeOnComplete: true, removeOnFail: { age: 7 * 24 * 3600 } },
    }),
  ],
  controllers: [TskitController],
  // Web-only processes (RUN_WORKER=0) queue syncs; the worker process sends them.
  providers: [trustSafetyProvider, CoopSync, MediaStore, ...(env.worker ? [CoopSyncProcessor] : [])],
  exports: [trustSafetyProvider, CoopSync, MediaStore],
})
export class TrustSafetyModule implements NestModule, BeforeApplicationShutdown {
  constructor(@Inject(TRUST_SAFETY) private readonly ts: TrustSafety) {}

  // After the HTTP server (main.ts) and the BullMQ worker have stopped, before the database closes:
  // stops tskit's poller once its in-flight sends finish (claims of sends cut short expire on their own).
  beforeApplicationShutdown() {
    return this.ts.close();
  }

  configure(consumer: MiddlewareConsumer) {
    // The webhook's signature covers the exact bytes: no JSON parser may touch them first.
    consumer.apply(express.raw({ type: () => true, limit: '1mb' })).forRoutes({ path: 'tskit/webhook', method: RequestMethod.POST });
    consumer.apply(express.json({ limit: '64kb' })).forRoutes({ path: 'tskit/api/*path', method: RequestMethod.ALL });
  }
}
