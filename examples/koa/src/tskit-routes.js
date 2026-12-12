// tskit's routes on Koa, mounted before the app's body parser:
//   POST /tskit/webhook   every Coop callback: the raw body, signature verified by ts.handleWebhook
//   /tskit/api/*          JSON API for the @tskit/ui elements (ts.http.handle)
//   GET  /tskit/ui/*      the Web Components bundle
import { send } from '@koa/send';
import Router from '@koa/router';
import { bodyParser } from '@koa/bodyparser';
import { uiDir } from '@tskit/ui';

const WEBHOOK_LIMIT = 1024 * 1024;

/** The request's bytes; Koa leaves the stream unread until a parser consumes it. */
async function rawBody(ctx) {
  const chunks = [];
  let size = 0;
  for await (const chunk of ctx.req) {
    size += chunk.length;
    ctx.assert(size <= WEBHOOK_LIMIT, 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Replies like the other frameworks' `res.json()`: JSON whatever the body's type, status as given. */
function json(ctx, { status, body }) {
  ctx.status = status;
  ctx.type = 'json';
  ctx.body = JSON.stringify(body ?? null);
}

/** `userOf(ctx)`: the session user (`{ id }`) or null. */
export function tskitRoutes(ts, { userOf }) {
  const router = new Router({ prefix: '/tskit' });

  router.post('/webhook', async (ctx) => {
    json(
      ctx,
      await ts.handleWebhook({
        rawBody: await rawBody(ctx),
        signature: ctx.get('coop-signature'),
        deliveryId: ctx.get('coop-delivery-id'),
      }),
    );
  });

  router.all('/api/{*path}', bodyParser({ enableTypes: ['json'], jsonLimit: '64kb' }), async (ctx) => {
    const user = await userOf(ctx);
    json(
      ctx,
      await ts.http.handle({
        method: ctx.method,
        path: ctx.path.slice('/tskit/api'.length),
        query: ctx.query,
        body: ctx.request.body,
        user: user ? { id: user.id } : null,
        contentType: ctx.get('content-type'),
      }),
    );
  });

  router.get('/ui/{*path}', (ctx) => send(ctx, ctx.path.slice('/tskit/ui'.length), { root: uiDir }));

  return router.routes();
}
