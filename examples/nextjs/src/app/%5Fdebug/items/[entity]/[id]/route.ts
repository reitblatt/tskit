import { debugItem } from '@tskit-examples/shared/debug';

import { prisma } from '@/lib/db';
import { tskit } from '@/lib/tskit';

// Introspection for the E2E suite (async Coop round trips): ENABLE_DEBUG_ROUTES=1 only.
const rows: Record<string, (id: string) => Promise<{ status: string; owner: string; gate?: unknown } | null>> = {
  post: async (id) => {
    const p = await prisma.post.findUnique({ where: { id } });
    return p && { status: p.status, owner: p.authorId, gate: p.gate };
  },
  comment: async (id) => {
    const c = await prisma.comment.findUnique({ where: { id } });
    return c && { status: c.status, owner: c.authorId };
  },
  user: async (id) => {
    const u = await prisma.user.findUnique({ where: { id } });
    return u && { status: u.suspendedAt ? 'suspended' : 'active', owner: u.id };
  },
};

export async function GET(_req: Request, { params }: { params: Promise<{ entity: string; id: string }> }) {
  if (process.env.ENABLE_DEBUG_ROUTES !== '1') return new Response('Not found', { status: 404 });
  const { entity, id } = await params;
  const row = Object.hasOwn(rows, entity) ? await rows[entity](id) : null;
  if (!row) return Response.json({ error: 'Not found' }, { status: 404 });
  const ts = await tskit();
  return Response.json(await debugItem(ts, ts.ref(entity, id), row));
}
