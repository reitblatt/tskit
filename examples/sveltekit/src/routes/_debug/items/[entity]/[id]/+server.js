import { debugItem } from '@tskit-examples/shared/debug';
import { error, json } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';

import { ts } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { comments, posts, users } from '#lib/server/db/schema.js';
import { DEBUG_ROUTES } from '#lib/server/env.js';

const one = async (table, id) => (await db.select().from(table).where(eq(table.id, id)))[0];

// The app's view of an item, for the E2E suite.
const rows = {
  post: async (id) => {
    const p = await one(posts, id);
    return p && { status: p.status, owner: p.authorId, gate: p.gate };
  },
  comment: async (id) => {
    const c = await one(comments, id);
    return c && { status: c.status, owner: c.authorId };
  },
  user: async (id) => {
    const u = await one(users, id);
    return u && { status: u.suspendedAt ? 'suspended' : 'active', owner: u.id };
  },
};

/** Introspection for the E2E suite (async Coop round trips). Only with ENABLE_DEBUG_ROUTES=1. */
export async function GET({ params }) {
  if (!DEBUG_ROUTES) error(404, 'Not found');
  const row = Object.hasOwn(rows, params.entity) ? await rows[params.entity](params.id) : undefined;
  if (!row) return json({ error: 'Not found' }, { status: 404 });
  return json(await debugItem(ts, ts.ref(params.entity, params.id), row));
}
