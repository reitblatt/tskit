// /tskit/webhook, /tskit/api/* and /tskit/ui/* (app/routes.ts): Coop's webhook (raw body), the JSON
// API of the @tskit/ui elements (as the signed-in user), and their script bundle.
import { services } from '../.server/http';
import type { Route } from './+types/tskit';

async function handle({ request, context }: Route.LoaderArgs | Route.ActionArgs) {
  const { tskit, tskitUi } = services(context);
  return (await tskit(request, context)) ?? tskitUi(request) ?? Response.json({ error: 'Not found' }, { status: 404 });
}

export { handle as action, handle as loader };
