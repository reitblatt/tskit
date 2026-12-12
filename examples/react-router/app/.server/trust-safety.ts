// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop (tskit's poller) are @tskit/core and @tskit/media.
import { extOf, now } from '@tskit-examples/shared/app';
import { createTrustSafety, type EntityRef, type TrustSafety } from '@tskit/core';
import { hmaMedia, type MediaSigner } from '@tskit/media';
import { and, desc, eq, inArray, ne, type SQL, sql } from 'drizzle-orm';

import config from '../../tskit.config.js';
import type { Db, Tx } from '../../database/db';
import { comments, type PostStatus, posts, users } from '../../database/schema';
import { drizzleStorage } from './tskit-storage';

export type Media = { write(file: string, bytes: Uint8Array): void; read(file: string): Buffer<ArrayBuffer>; delete(file: string): void };

/**
 * The app's one call site for "send this item to Coop once the write commits": every write path
 * calls it inside its Drizzle transaction, so tskit's queue row commits or rolls back with the write.
 */
export const syncToCoop = (ts: Pick<TrustSafety, 'enqueueSync'>, tx: Tx, ref: EntityRef) => ts.enqueueSync(ref, { tx });

const TABLE = { post: posts, comment: comments } as const;
type Content = keyof typeof TABLE;

/** `worker`: this process runs tskit's poller (items, reports, appeals); web-only processes don't. */
export function makeTrustSafety({ db, root, appUrl, signer, media, worker }: { db: Db; root: string; appUrl: string; signer: MediaSigner; media: Media; worker: boolean }) {
  // Hooks get the transaction the library runs in as { tx } (a Drizzle transaction, typed unknown):
  // query through it when it is set.
  const q = (tx: unknown) => (tx as Tx | undefined) ?? db;
  const refs = (entity: string, rows: { id: string }[]) => rows.map((r) => ({ entity, id: r.id }));
  const newest = (tx: unknown, t: typeof posts | typeof comments, where: SQL, limit: number) =>
    q(tx)
      .select({ id: t.id })
      .from(t)
      .where(and(where, ne(t.status, 'deleted')))
      .orderBy(desc(t.createdAt))
      .limit(limit);

  // Effects are idempotent status transitions; anything else (a deleted post, say) stays put.
  const move =
    (to: PostStatus, from: PostStatus[]) =>
    async ({ ref }: { ref: EntityRef }) => {
      // posts and comments share `id` and `status` (comments use a subset of the statuses).
      const t = TABLE[ref.entity as Content] as typeof posts;
      await db
        .update(t)
        .set({ status: to })
        .where(and(eq(t.id, ref.id), inArray(t.status, from)));
    };
  /** Sets the user's suspension and queues the new version for Coop, in one transaction. */
  const setSuspended = (suspended: boolean) => (ctx: { ref: EntityRef }) =>
    db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ suspendedAt: suspended ? sql`coalesce(${users.suspendedAt}, ${now()})` : null })
        .where(eq(users.id, ctx.ref.id));
      await syncToCoop(ts, tx, ctx.ref);
    });

  const ts = createTrustSafety({
    config,
    configDir: root,
    storage: drizzleStorage(db),
    delivery: { intervalMs: worker ? 1000 : false },
    load: {
      user: async (id, { tx }) => {
        const u = await q(tx).query.users.findFirst({ where: eq(users.id, id) });
        return u && { username: u.username, bio: u.bio, joinedAt: u.createdAt, suspended: Boolean(u.suspendedAt) };
      },
      post: async (id, { tx }) => {
        const p = await q(tx).query.posts.findFirst({ where: eq(posts.id, id) });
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
        const c = await q(tx).query.comments.findFirst({ where: eq(comments.id, id) });
        return c && { body: c.body, author: c.authorId, post: c.postId, createdAt: c.createdAt, url: `${appUrl}/posts/${c.postId}#${c.id}`, deleted: c.status === 'deleted' };
      },
    },
    relations: {
      thread: async (postRef, _entity, { tx }) => refs('comment', (await newest(tx, comments, eq(comments.postId, postRef.id), 20)).reverse()),
      byCreator: async (userRef, { tx }) => [
        ...refs('post', await newest(tx, posts, eq(posts.authorId, userRef.id), 5)),
        ...refs('comment', await newest(tx, comments, eq(comments.authorId, userRef.id), 5)),
      ],
    },
    describe: { user: (u) => `@${u.username}` },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    mediaUrl: (ref, _field, ext) => signer.url(ref.id, ext as string | undefined),
    // Called when a `bank:` action bans a post's image.
    media: hmaMedia({
      read: async (ref) => {
        const p = await db.query.posts.findFirst({ where: eq(posts.id, ref.id) });
        return media.read(p!.imageFile!);
      },
    }),
    // Only what readers can see is reportable.
    canReport: async ({ target, data }, { tx }) => {
      if (data.deleted) return false;
      if (target.entity === 'user') return true;
      const t = TABLE[target.entity as Content];
      const [row] = await q(tx).select({ status: t.status }).from(t).where(eq(t.id, target.id));
      return row?.status === 'published';
    },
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
