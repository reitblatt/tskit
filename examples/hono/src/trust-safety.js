// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop (tskit's poller) are @tskit/core and @tskit/media.
import { fileURLToPath } from 'node:url';

import { extOf, now } from '@tskit-examples/shared/app';
import { createTrustSafety } from '@tskit/core';
import { hmaMedia } from '@tskit/media';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';

import config from '../tskit.config.js';
import { comments, posts, users } from './schema.js';

/**
 * The app's one call site for "send this item to Coop once the write commits": every write path
 * calls it inside its transaction, so the queued sync commits or rolls back with the write, and
 * tskit's poller sends the item's current version.
 */
export const syncToCoop = (ts, tx, ref) => ts.enqueueSync(ref, { tx });

const TABLE = { post: posts, comment: comments };

/** `worker`: this process runs tskit's poller (item syncs, reports, appeals); web-only processes don't. */
export function makeTrustSafety({ db, storage, appUrl, signer, media, worker }) {
  // Hooks get the transaction the library runs in as { tx }: query through it when it is set.
  const q = (tx) => tx ?? db;
  const byId = (tx, table, id) => q(tx).select().from(table).where(eq(table.id, id)).get();
  const refs = (entity, rows) => rows.map((r) => ({ entity, id: r.id }));
  const recent = (tx, table, column, value, limit) =>
    q(tx)
      .select({ id: table.id })
      .from(table)
      .where(and(eq(column, value), ne(table.status, 'deleted')))
      .orderBy(desc(table.createdAt))
      .limit(limit);

  // Effects are idempotent status transitions; anything else (a deleted post, say) stays put.
  const move =
    (to, from) =>
    async ({ ref }) => {
      const table = TABLE[ref.entity];
      await db
        .update(table)
        .set({ status: to })
        .where(and(eq(table.id, ref.id), inArray(table.status, from)));
    };
  /** Sets the user's suspension and queues the new version for Coop, in one transaction. */
  const setSuspended = (suspended) => (ctx) =>
    db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ suspendedAt: suspended ? sql`coalesce(${users.suspendedAt}, ${now()})` : null })
        .where(eq(users.id, ctx.ref.id));
      await syncToCoop(ts, tx, ctx.ref);
    });

  const ts = createTrustSafety({
    config,
    configDir: fileURLToPath(new URL('..', import.meta.url)),
    storage,
    delivery: { intervalMs: worker ? 1000 : false },
    load: {
      user: async (id, { tx }) => {
        const u = await byId(tx, users, id);
        return u && { username: u.username, bio: u.bio, joinedAt: u.createdAt, suspended: Boolean(u.suspendedAt) };
      },
      post: async (id, { tx }) => {
        const p = await byId(tx, posts, id);
        return (
          p && {
            title: p.title,
            body: p.body,
            image: p.imageFile ? extOf(p.imageMime) : undefined,
            author: p.authorId,
            createdAt: p.createdAt,
            url: `${appUrl}/posts/${p.id}`,
            deleted: p.status === 'deleted',
          }
        );
      },
      comment: async (id, { tx }) => {
        const c = await byId(tx, comments, id);
        return c && { body: c.body, author: c.authorId, post: c.postId, createdAt: c.createdAt, url: `${appUrl}/posts/${c.postId}#${c.id}`, deleted: c.status === 'deleted' };
      },
    },
    relations: {
      thread: async (postRef, _entity, { tx }) => refs('comment', (await recent(tx, comments, comments.postId, postRef.id, 20)).reverse()),
      byCreator: async (userRef, { tx }) => [
        ...refs('post', await recent(tx, posts, posts.authorId, userRef.id, 5)),
        ...refs('comment', await recent(tx, comments, comments.authorId, userRef.id, 5)),
      ],
    },
    describe: { user: (u) => `@${u.username}` },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    mediaUrl: (ref, _field, ext) => signer.url(ref.id, ext),
    // Called when a `bank:` action bans a post's image.
    media: hmaMedia({ read: async (ref) => media.read((await byId(undefined, posts, ref.id)).imageFile) }),
    // Only what readers can see is reportable.
    canReport: async ({ target, data }, { tx }) => !data.deleted && (target.entity === 'user' || (await byId(tx, TABLE[target.entity], target.id))?.status === 'published'),
    effects: {
      remove: move('removed', ['published', 'held']),
      restore: move('published', ['removed', 'blocked', 'held']),
      hold: move('held', ['published']),
      approve: move('published', ['held', 'removed', 'blocked']),
      suspend: setSuspended(true),
      unsuspend: setSuspended(false),
      // warn: the library's notification is the whole effect.
    },
  });
  return ts;
}
