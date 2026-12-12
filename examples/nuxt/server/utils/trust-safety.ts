// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop are @tskit/core and @tskit/media.
import { extOf, requireSecret } from '@tskit-examples/shared/app';
import { createTrustSafety, type EffectContext, type EntityRef, sqlStorage } from '@tskit/core';
import { hmaMedia } from '@tskit/media';

import config from '../../tskit.config.js';

const q = (tx?: Tx) => tx ?? prisma;

/** The current status of a post or comment, read through `tx` when set. */
async function statusOf(ref: EntityRef, tx?: Tx) {
  const where = { where: { id: ref.id }, select: { status: true } };
  return (ref.entity === 'post' ? await q(tx).post.findUnique(where) : await q(tx).comment.findUnique(where))?.status;
}

async function recentIds(tx: Tx | undefined, entity: 'post' | 'comment', where: Record<string, string>, take: number) {
  const args = { where: { ...where, status: { not: 'deleted' } }, orderBy: { createdAt: 'desc' as const }, take, select: { id: true } };
  const rows = entity === 'post' ? await q(tx).post.findMany(args) : await q(tx).comment.findMany(args);
  return rows.map((r) => ({ entity, id: r.id }));
}

/**
 * The app's one call site for "send this item to Coop once the write commits": every write calls it
 * inside its Prisma transaction, so the queued sync commits or rolls back with the write. tskit's
 * poller sends it.
 */
export const syncToCoop = (ts: TrustSafety, tx: Tx, ref: EntityRef) => ts.enqueueSync(ref, { tx });

// Effects are idempotent status transitions; anything else (a deleted post, say) stays put.
const move =
  (to: string, from: string[]) =>
  async ({ ref }: EffectContext) => {
    const args = { where: { id: ref.id, status: { in: from } }, data: { status: to } };
    if (ref.entity === 'post') await prisma.post.updateMany(args);
    else await prisma.comment.updateMany(args);
  };

/** Sets the user's suspension and queues the new version for Coop, in one transaction. */
const setSuspended =
  (suspended: boolean) =>
  ({ ref, ts }: EffectContext) =>
    prisma.$transaction(async (tx) => {
      // Keeps the first suspension's time when a second suspend arrives.
      await tx.user.updateMany({ where: { id: ref.id, ...(suspended ? { suspendedAt: null } : {}) }, data: { suspendedAt: suspended ? new Date() : null } });
      await syncToCoop(ts as TrustSafety, tx, ref);
    });

function makeTrustSafety() {
  return createTrustSafety({
    config,
    // `.tskit/state.json` (written by `tskit sync`) is in the app's directory, where it is started.
    configDir: process.cwd(),
    // tskit's tables go in their own schema, which Prisma Migrate doesn't manage.
    storage: sqlStorage(prismaExecutor(prisma), { schema: 'tskit' }),
    delivery: { intervalMs: WORKER ? 1000 : false },
    load: {
      user: async (id, { tx }) => {
        const u = await q(tx as Tx).user.findUnique({ where: { id } });
        return u && { username: u.username, bio: u.bio, joinedAt: u.createdAt.toISOString(), suspended: u.suspendedAt !== null };
      },
      post: async (id, { tx }) => {
        const p = await q(tx as Tx).post.findUnique({ where: { id } });
        return (
          p && {
            title: p.title,
            body: p.body,
            image: p.imageFile && p.imageMime ? extOf(p.imageMime) : undefined,
            author: p.authorId,
            createdAt: p.createdAt.toISOString(),
            url: `${APP_URL}/posts/${p.id}`,
            deleted: p.status === 'deleted',
          }
        );
      },
      comment: async (id, { tx }) => {
        const c = await q(tx as Tx).comment.findUnique({ where: { id } });
        return (
          c && {
            body: c.body,
            author: c.authorId,
            post: c.postId,
            createdAt: c.createdAt.toISOString(),
            url: `${APP_URL}/posts/${c.postId}#${c.id}`,
            deleted: c.status === 'deleted',
          }
        );
      },
    },
    relations: {
      thread: async (postRef, _entity, { tx }) => (await recentIds(tx as Tx, 'comment', { postId: postRef.id }, 20)).reverse(),
      byCreator: async (userRef, { tx }) => [
        ...(await recentIds(tx as Tx, 'post', { authorId: userRef.id }, 5)),
        ...(await recentIds(tx as Tx, 'comment', { authorId: userRef.id }, 5)),
      ],
    },
    describe: { user: (u) => `@${u.username}` },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    mediaUrl: (ref, _field, ext) => useMediaSigner().url(ref.id, ext),
    // Called when a `bank:` action bans a post's image.
    media: hmaMedia({
      read: async (ref) => {
        const file = (await prisma.post.findUnique({ where: { id: ref.id } }))?.imageFile;
        if (!file) throw new Error(`${ref.entity}:${ref.id} has no image`);
        return media.read(file);
      },
    }),
    // Only what readers can see is reportable.
    canReport: async ({ target, data }, { tx }) => !data.deleted && (target.entity === 'user' || (await statusOf(target, tx as Tx)) === 'published'),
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
}

export type TrustSafety = ReturnType<typeof makeTrustSafety>;

let instance: Promise<TrustSafety> | undefined;

/** Creates tskit once: its tables, Coop state, and (unless RUN_WORKER=0) the poller. Started by server/plugins/tskit.ts. */
export function startTrustSafety(): Promise<TrustSafety> {
  instance ??= (async () => {
    requireSecret('SESSION_SECRET');
    useMediaSigner();
    media.init();
    const ts = makeTrustSafety();
    // The tskit tables (an app could apply `tskit migrations sql` with its migration tool instead).
    await ts.storage.migrate();
    await ts.ready();
    return ts;
  })();
  return instance;
}

/** tskit, once it is ready: every request handler awaits this. */
export const useTrustSafety = () => startTrustSafety();
