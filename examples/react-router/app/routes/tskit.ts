// /tskit/*: Coop's webhook (raw body), the JSON API of the @tskit/ui elements (as the signed-in
// user), and their script bundle.
import { createUiServer } from '@tskit/ui/serve';

import { services } from '../.server/http';
import type { Route } from './+types/tskit';

const serveUi = createUiServer();

async function handle({ request, context }: Route.LoaderArgs | Route.ActionArgs) {
  return (await services(context).tskit(request, context)) ?? serveUi(request) ?? Response.json({ error: 'Not found' }, { status: 404 });
}

export { handle as action, handle as loader };
