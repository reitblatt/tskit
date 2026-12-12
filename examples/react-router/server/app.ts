// The server build's entry (vite.config.ts): starts the services, then hands Express the React
// Router request handler with the services on every request's router context.
import { createRequestHandler } from '@react-router/express';
import { RouterContextProvider } from 'react-router';

import { startServices } from '../app/.server/services';
import { servicesContext } from '../app/context';

export async function createApp(root: string) {
  const services = await startServices(root);
  const handler = createRequestHandler({
    build: () => import('virtual:react-router/server-build'),
    getLoadContext() {
      const context = new RouterContextProvider();
      context.set(servicesContext, services);
      return context;
    },
  });
  return { handler, services };
}
