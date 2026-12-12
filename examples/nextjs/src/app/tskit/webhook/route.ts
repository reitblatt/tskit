import { readBody } from '@/lib/body';
import { tskit } from '@/lib/tskit';

/** Every Coop callback. tskit verifies the signature over the raw bytes. */
export async function POST(req: Request) {
  const rawBody = await readBody(req, 1024 * 1024);
  if (!rawBody) return Response.json({ error: 'Payload too large' }, { status: 413 });
  const result = await (await tskit()).handleWebhook({ rawBody, signature: req.headers.get('coop-signature') ?? undefined, deliveryId: req.headers.get('coop-delivery-id') ?? undefined });
  return Response.json(result.body, { status: result.status });
}
