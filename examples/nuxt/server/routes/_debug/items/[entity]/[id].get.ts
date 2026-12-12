// Introspection for the E2E suite (async Coop round trips). Off unless ENABLE_DEBUG_ROUTES=1.
import { debugItem } from '@tskit-examples/shared/debug';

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

export default defineEventHandler(async (event) => {
  const entity = getRouterParam(event, 'entity') ?? '';
  const id = getRouterParam(event, 'id', { decode: true }) ?? '';
  const row = DEBUG_ROUTES && Object.hasOwn(rows, entity) ? await rows[entity](id) : null;
  if (!row) throw createError({ statusCode: 404, statusMessage: 'Not found' });
  const ts = await useTrustSafety();
  return debugItem(ts, ts.ref(entity, id), row);
});
