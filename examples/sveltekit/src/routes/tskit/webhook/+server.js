import { json } from '@sveltejs/kit';

import { ts } from '#lib/server/app.js';

/** Every Coop callback. SvelteKit doesn't parse request bodies, so tskit gets the bytes Coop signed. */
export async function POST({ request }) {
  const result = await ts.handleWebhook({
    rawBody: new Uint8Array(await request.arrayBuffer()),
    signature: request.headers.get('coop-signature') ?? undefined,
    deliveryId: request.headers.get('coop-delivery-id') ?? undefined,
  });
  return json(result.body, { status: result.status });
}
