// The Fastify application: plugins in dependency order, then the routes.
import fastifyFormbody from '@fastify/formbody';
import fastifyMultipart from '@fastify/multipart';
import { MAX_IMAGE_BYTES } from '@tskit-examples/shared/app';
import { tskitPlugin } from '@tskit/fastify';
import Fastify, { LogController } from 'fastify';

import auth from './auth.js';
import db from './db.js';
import routes, { withFlash } from './routes.js';
import trustSafety from './trust-safety.js';
import * as V from './views.js';

/**
 * @param {object} o
 * @param {string} o.databaseUrl
 * @param {string} o.appUrl
 * @param {string} o.sessionSecret
 * @param {{ url: Function, verifyRequest: Function }} o.signer  createMediaSigner()
 * @param {{ write: Function, read: Function, delete: Function }} o.media  image files
 * @param {boolean} o.worker       run tskit's poller in this process
 * @param {boolean} o.debugRoutes  ENABLE_DEBUG_ROUTES
 */
export async function buildApp(o) {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    // Errors are logged either way; a line per request only at LOG_LEVEL=debug.
    logController: new LogController({ disableRequestLogging: process.env.LOG_LEVEL !== 'debug' }),
  });

  await app.register(db, { connectionString: o.databaseUrl });
  await app.register(trustSafety, { appUrl: o.appUrl, signer: o.signer, media: o.media, worker: o.worker });
  await app.register(auth, { secret: o.sessionSecret, secure: o.appUrl.startsWith('https:') });

  // Every page: the layout, with the signed-in user's notices and the flash message.
  app.decorateReply('page', async function (title, body, status = 200) {
    const { user, query } = this.request;
    const me = user ? await app.ts.me(app.ts.ref('user', user.id)) : null;
    return this.code(status).type('text/html; charset=utf-8').send(V.layout({ title, user, me, flash: query?.flash, body }));
  });

  // /tskit: Coop's webhook, the JSON API the @tskit/ui elements call, and their bundle.
  await app.register(tskitPlugin, { ts: app.ts, getUser: (request) => request.user && { id: request.user.id } });
  await app.register(fastifyFormbody);
  await app.register(fastifyMultipart, { limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } });
  await app.register(routes, { media: o.media, signer: o.signer, debugRoutes: o.debugRoutes });

  app.setNotFoundHandler((request, reply) => reply.page('Not found', '<p>Not found.</p>', 404));
  app.setErrorHandler((error, request, reply) => {
    if (error.code === 'FST_REQ_FILE_TOO_LARGE') return reply.redirect(withFlash('/', 'Images must be under 10 MB'));
    // Fastify's default: 4xx as JSON, 5xx logged.
    throw error;
  });
  return app;
}
