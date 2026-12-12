// tskit's HTTP surface as a Hono sub-app: `app.route('/', tskitRoutes(ts, { getUser }))`.
//   POST /tskit/webhook   every Coop callback (raw body, signature verified by tskit)
//   /tskit/api/*          JSON API for the @tskit/ui elements (`ts.http.handle`)
//   GET /tskit/ui/*       the Web Components bundle
import { serveStatic } from '@hono/node-server/serve-static';
import { uiDir } from '@tskit/ui';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

const BASE = '/tskit';
const tooLarge = (c) => c.json({ error: 'Payload too large' }, 413);

/** `getUser(c)`: the signed-in user (a row with `id`), or null. */
export function tskitRoutes(ts, { getUser }) {
  const app = new Hono().basePath(BASE);

  app.post('/webhook', bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge }), async (c) => {
    const result = await ts.handleWebhook({
      rawBody: new Uint8Array(await c.req.arrayBuffer()),
      signature: c.req.header('coop-signature'),
      deliveryId: c.req.header('coop-delivery-id'),
    });
    return c.json(result.body, result.status);
  });

  app.all('/api/*', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => {
    let body;
    if (c.req.header('content-type')?.startsWith('application/json')) {
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON' }, 400);
      }
    }
    // The undecoded path: tskit decodes refs in it (`/status/post%3Ap1`) itself.
    const path = new URL(c.req.url).pathname.slice(`${BASE}/api`.length) || '/';
    const user = await getUser(c);
    const result = await ts.http.handle({
      method: c.req.method,
      path,
      query: c.req.query(),
      body,
      user: user ? { id: user.id } : null,
      contentType: c.req.header('content-type'),
    });
    return c.json(result.body, result.status);
  });

  app.get('/ui/*', serveStatic({ root: uiDir, rewriteRequestPath: (p) => p.slice(`${BASE}/ui`.length) }));

  app.onError((e, c) => {
    console.error('[tskit]', e);
    return c.json({ error: 'Something went wrong' }, 500);
  });
  return app;
}
