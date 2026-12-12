// POST /tskit/webhook: every Coop callback. tskit verifies the signature over the raw bytes.
import { readBody, services } from '../.server/http';
import type { Route } from './+types/tskit.webhook';

export async function action({ request, context }: Route.ActionArgs) {
  const rawBody = await readBody(request, 1024 * 1024);
  if (!rawBody) return Response.json({ error: 'Payload too large' }, { status: 413 });
  const result = await services(context).ts.handleWebhook({
    rawBody,
    signature: request.headers.get('coop-signature') ?? undefined,
    deliveryId: request.headers.get('coop-delivery-id') ?? undefined,
  });
  return Response.json(result.body, { status: result.status });
}
