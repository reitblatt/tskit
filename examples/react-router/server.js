// The Node server, as in React Router's node-postgres template: Express serves the client build's
// assets and hands every other request to the React Router handler (server/app.ts), which in
// development comes from Vite's dev server instead of the build.
import express from 'express';

import { framework } from '@tskit-examples/shared/frameworks';

const DEVELOPMENT = process.env.NODE_ENV === 'development';
const PORT = Number(process.env.PORT ?? framework('react-router').port);
const root = import.meta.dirname;

const app = express();
app.disable('x-powered-by');

let createApp;
if (DEVELOPMENT) {
  const vite = await import('vite').then((v) => v.createServer({ root, server: { middlewareMode: true } }));
  app.use(vite.middlewares);
  ({ createApp } = await vite.ssrLoadModule('./server/app.ts'));
} else {
  app.use('/assets', express.static(`${root}/build/client/assets`, { immutable: true, maxAge: '1y' }));
  app.use(express.static(`${root}/build/client`, { maxAge: '1h' }));
  ({ createApp } = await import('./build/server/index.js'));
}

let services;
try {
  let handler;
  ({ handler, services } = await createApp(root));
  app.use(handler);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
const { ts, appUrl, worker } = services;

// All interfaces: HMA's Docker container fetches media from the host's bridge address.
const server = app.listen(PORT, '0.0.0.0', () =>
  console.log(`Listening on ${appUrl} (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId}${worker ? '' : ', web only'})`),
);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close();
    services.close().finally(() => process.exit(0));
  });
}
