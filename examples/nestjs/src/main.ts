import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { uiDir } from '@tskit/ui';

import { AppModule } from './app.module.js';
import { ensureDatabase } from './database.js';
import { env } from './env.js';
import { TRUST_SAFETY, type TrustSafety } from './trust-safety/trust-safety.provider.js';

await ensureDatabase(env.databaseUrl);

// Body parsers are per route (AppModule, TrustSafetyModule): the webhook needs its raw body.
const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
app.disable('x-powered-by');
// The Web Components bundle (`elements.js` and its imports) the pages load.
app.useStaticAssets(uiDir, { prefix: '/tskit/ui/', index: false });
// SIGTERM/SIGINT: close the BullMQ worker, tskit's poller (TrustSafetyModule), the server, the database.
app.enableShutdownHooks();

// All interfaces: HMA's Docker container fetches media from the host's bridge address.
await app.listen(env.port, '0.0.0.0');
const ts = app.get<TrustSafety>(TRUST_SAFETY);
new Logger('App').log(`Listening on ${env.appUrl} (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId}${env.worker ? '' : ', web only'})`);
