import { tskit } from '@/lib/tskit';

export const dynamic = 'force-dynamic';

// instrumentation.ts has started tskit before the server takes requests.
export async function GET() {
  await tskit();
  return Response.json({ ok: true });
}
