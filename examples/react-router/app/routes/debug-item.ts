// Introspection for the E2E suite (async Coop round trips): only with ENABLE_DEBUG_ROUTES=1.
import { debugItem } from '@tskit-examples/shared/debug';
import { eq } from 'drizzle-orm';

import { comments, posts, users } from '../../database/schema';
import { services } from '../.server/http';
import type { Route } from './+types/debug-item';

export async function loader({ params, context }: Route.LoaderArgs) {
  const { db, ts, debugRoutes } = services(context);
  if (!debugRoutes) return Response.json({ error: 'Not found' }, { status: 404 });
  const rows: Record<string, (id: string) => Promise<{ status: string; owner: string; gate?: unknown } | undefined>> = {
    post: async (id) => {
      const p = await db.query.posts.findFirst({ where: eq(posts.id, id) });
      return p && { status: p.status, owner: p.authorId, gate: p.gate };
    },
    comment: async (id) => {
      const c = await db.query.comments.findFirst({ where: eq(comments.id, id) });
      return c && { status: c.status, owner: c.authorId };
    },
    user: async (id) => {
      const u = await db.query.users.findFirst({ where: eq(users.id, id) });
      return u && { status: u.suspendedAt ? 'suspended' : 'active', owner: u.id };
    },
  };
  const row = Object.hasOwn(rows, params.entity) ? await rows[params.entity](params.id) : undefined;
  if (!row) return Response.json({ error: 'Not found' }, { status: 404 });
  return Response.json(await debugItem(ts, ts.ref(params.entity, params.id), row));
}
