import { and, desc, eq, ne } from 'drizzle-orm';

import { postRef, ts } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { posts } from '#lib/server/db/schema.js';
import { requireUser } from '#lib/server/guards.js';

export async function load({ locals }) {
  const user = requireUser(locals);
  const mine = await db
    .select()
    .from(posts)
    .where(and(eq(posts.authorId, user.id), ne(posts.status, 'deleted')))
    .orderBy(desc(posts.createdAt));
  return {
    posts: await Promise.all(
      mine.map(async (p) => ({
        id: p.id,
        title: p.title,
        status: p.status,
        hasImage: Boolean(p.imageFile),
        // The decision on the post its author can appeal, or has appealed.
        decision: (await ts.status(postRef(p.id))).enforcements.find((e) => e.canAppeal || e.appeal)?.id ?? null,
      })),
    ),
  };
}
