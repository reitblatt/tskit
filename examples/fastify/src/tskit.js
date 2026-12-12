// tskit's HTTP surface, registered with `{ prefix: '/tskit' }`: Coop's webhook, the JSON API the
// @tskit/ui elements call, and the elements' bundle.
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

import { uiDir } from '@tskit/ui';

export default async function tskitRoutes(app) {
  const { ts } = app;

  // Coop signs the exact bytes it sends: in this scope every body arrives unparsed, as a Buffer.
  app.register(async (webhook) => {
    webhook.removeAllContentTypeParsers();
    webhook.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (request, body, done) => done(null, body));
    webhook.post('/webhook', async (request, reply) => {
      const { headers } = request;
      const result = await ts.handleWebhook({ rawBody: request.body ?? Buffer.alloc(0), signature: headers['coop-signature'], deliveryId: headers['coop-delivery-id'] });
      return reply.code(result.status).send(result.body);
    });
  });

  // Fastify parses JSON and text bodies; any other type arrives unparsed rather than as Fastify's
  // own 415, so ts.http.handle answers it as it does every request not typed JSON.
  app.register(async (api) => {
    api.addContentTypeParser('*', { parseAs: 'buffer' }, (request, body, done) => done(null, undefined));
    api.route({
      method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      url: '/api/*',
      bodyLimit: 64 * 1024,
      handler: async (request, reply) => {
        // The path as sent, below /tskit/api: tskit decodes its parameters itself.
        const path = new URL(request.url, 'http://localhost').pathname.slice(`${app.prefix}/api`.length);
        const result = await ts.http.handle({
          method: request.method,
          path,
          query: request.query,
          body: request.body,
          user: request.user && { id: request.user.id },
          contentType: request.headers['content-type'],
        });
        return reply.code(result.status).send(result.body);
      },
    });
  });

  const root = resolve(uiDir);
  app.get('/ui/*', async (request, reply) => {
    const file = resolve(root, request.params['*']);
    if (!file.startsWith(root + sep) || extname(file) !== '.js') return reply.callNotFound();
    const source = await readFile(file).catch(() => null);
    if (!source) return reply.callNotFound();
    return reply.type('text/javascript; charset=utf-8').send(source);
  });
}
