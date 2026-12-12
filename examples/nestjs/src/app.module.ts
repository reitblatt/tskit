import { BullModule } from '@nestjs/bullmq';
import { Controller, Get, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import express from 'express';
import { Redis } from 'ioredis';

import { AuthController } from './auth/auth.controller.js';
import { ActiveUserGuard, SignedInGuard } from './auth/guards.js';
import { SessionMiddleware } from './auth/session.js';
import { DebugController } from './debug/debug.controller.js';
import { Comment } from './entities/comment.entity.js';
import { Post } from './entities/post.entity.js';
import { User } from './entities/user.entity.js';
import { env } from './env.js';
import { AppTables1797071838861 } from './migrations/1797071838861-AppTables.js';
import { PostsController } from './posts/posts.controller.js';
import { PostsService } from './posts/posts.service.js';
import { TrustSafetyModule } from './trust-safety/trust-safety.module.js';
import { UsersController } from './users/users.controller.js';
import { PageExceptionFilter, PageInterceptor, PageRenderer } from './views/pages.js';

@Controller()
class HealthController {
  /** Answers once Nest has initialized every provider, tskit included. */
  @Get('healthz')
  health() {
    return { ok: true };
  }
}

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      url: env.databaseUrl,
      entities: [User, Post, Comment],
      migrations: [AppTables1797071838861],
      migrationsRun: true,
    }),
    // Keys under REDIS_PREFIX (tskit-nestjs): this app shares Redis with others. Under ESM, BullMQ
    // takes a client instance rather than connection options.
    BullModule.forRoot({ connection: new Redis(env.redisUrl, { maxRetriesPerRequest: null }), prefix: env.redisPrefix }),
    TrustSafetyModule,
  ],
  controllers: [HealthController, AuthController, PostsController, UsersController, ...(env.debugRoutes ? [DebugController] : [])],
  providers: [
    PostsService,
    PageRenderer,
    SignedInGuard,
    ActiveUserGuard,
    { provide: APP_INTERCEPTOR, useClass: PageInterceptor },
    { provide: APP_FILTER, useClass: PageExceptionFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // Forms; tskit's routes parse their own bodies (TrustSafetyModule), new posts are multipart (multer).
    consumer.apply(express.urlencoded({ extended: false })).exclude('tskit/*path').forRoutes('{*path}');
    consumer.apply(SessionMiddleware).forRoutes('{*path}');
  }
}
