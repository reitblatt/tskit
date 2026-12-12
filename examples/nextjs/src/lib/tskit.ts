// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop are @tskit/core and @tskit/media.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { extOf } from '@tskit-examples/shared/app';
import { createTrustSafety, type EntityRef, type TrustSafetyConfig } from '@tskit/core';
import { hmaMedia } from '@tskit/media';

import { prisma } from './db';
import { env } from './env';
import { media, signer } from './media';
import { isPrismaTx, prismaStorage, type Tx } from './prisma-storage';

// Hooks get the transaction the library runs in as { tx }: query through it when it is set.
const q = (tx: unknown) => (isPrismaTx(tx) ? tx : prisma);
const refs = (entity: string, rows: { id: string }[]) => rows.map((r) => ({ entity, id: r.id }));
const recent = { where: { status: { not: 'deleted' } }, select: { id: true }, orderBy: { createdAt: 'desc' } } as const;

function create(config: TrustSafetyConfig) {
  const { appUrl, worker } = env();
  const post = (id: string, tx?: unknown) => q(tx).post.findUnique({ where: { id } });

  // Effects are idempotent status transitions; anything else (a deleted post, say) stays put.
  const move =
    (to: string, from: string[]) =>
    async ({ ref }: { ref: EntityRef }) => {
      const where = { id: ref.id, status: { in: from } };
      if (ref.entity === 'post') await prisma.post.updateMany({ where, data: { status: to } });
      else await prisma.comment.updateMany({ where, data: { status: to } });
    };
  /** Sets the user's suspension and queues the new version for Coop, in one transaction. */
  const setSuspended =
    (suspended: boolean) =>
    ({ ref }: { ref: EntityRef }) =>
      prisma.$transaction(async (tx) => {
        await tx.user.updateMany({ where: { id: ref.id, ...(suspended ? { suspendedAt: null } : {}) }, data: { suspendedAt: suspended ? new Date() : null } });
        await syncToCoop(tx, ref);
      });

  return createTrustSafety({
    config,
    configDir: process.cwd(),
    storage: prismaStorage(prisma),
    delivery: { intervalMs: worker ? 1000 : false },
    load: {
      user: async (id, { tx }) => {
        const u = await q(tx).user.findUnique({ where: { id } });
        return u && { username: u.username, bio: u.bio, joinedAt: u.createdAt.toISOString(), suspended: Boolean(u.suspendedAt) };
      },
      post: async (id, { tx }) => {
        const p = await post(id, tx);
        return (
          p && {
            title: p.title,
            body: p.body,
            image: p.imageFile ? extOf(p.imageMime) : undefined,
            author: p.authorId,
            createdAt: p.createdAt.toISOString(),
            url: `${appUrl}/posts/${p.id}`,
            deleted: p.status === 'deleted',
          }
        );
      },
      comment: async (id, { tx }) => {
        const c = await q(tx).comment.findUnique({ where: { id } });
        return (
          c && {
            body: c.body,
            author: c.authorId,
            post: c.postId,
            createdAt: c.createdAt.toISOString(),
            url: `${appUrl}/posts/${c.postId}#${c.id}`,
            deleted: c.status === 'deleted',
          }
        );
      },
    },
    relations: {
      thread: async (postRef, _entity, { tx }) => refs('comment', (await q(tx).comment.findMany({ ...recent, where: { ...recent.where, postId: postRef.id }, take: 20 })).reverse()),
      byCreator: async (userRef, { tx }) => [
        ...refs('post', await q(tx).post.findMany({ ...recent, where: { ...recent.where, authorId: userRef.id }, take: 5 })),
        ...refs('comment', await q(tx).comment.findMany({ ...recent, where: { ...recent.where, authorId: userRef.id }, take: 5 })),
      ],
    },
    describe: { user: (u) => `@${String(u.username)}` },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    mediaUrl: (ref, _field, ext) => signer().url(ref.id, String(ext)),
    // Called when a `bank:` action bans a post's image.
    media: hmaMedia({ read: async (ref: EntityRef) => media.read((await post(ref.id))!.imageFile!) }),
    // Only what readers can see is reportable.
    canReport: async ({ target, data }, { tx }) => {
      if (data.deleted) return false;
      if (target.entity === 'user') return true;
      const row = target.entity === 'post' ? await post(target.id, tx) : await q(tx).comment.findUnique({ where: { id: target.id } });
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
}

export type TrustSafety = ReturnType<typeof create>;

const g = globalThis as { tskit?: Promise<TrustSafety> };

/**
 * The process's TrustSafety, ready: instrumentation.ts starts it before the server takes requests
 * (and with it tskit's poller), routes and pages get the same instance.
 */
export function tskit(): Promise<TrustSafety> {
  g.tskit ??= (async () => {
    // tskit.config.js is the CLI's too. Node loads it: bundled, it would pull in the shared test kit
    // (its bank seeds' images).
    const configFile = pathToFileURL(join(process.cwd(), 'tskit.config.js')).href;
    const ts = create((await import(/* turbopackIgnore: true */ configFile)).default);
    // tskit's tables, in the `tskit` schema; the app's come from Prisma Migrate (`prisma migrate deploy`).
    await ts.storage.migrate();
    await ts.ready();
    return ts;
  })();
  return g.tskit;
}

/**
 * The app's one call site for "send this item to Coop once the write commits": every write path
 * calls it inside its Prisma transaction, and tskit's poller sends the item after the commit.
 */
export async function syncToCoop(tx: Tx, ref: EntityRef) {
  await (await tskit()).enqueueSync(ref, { tx });
}

export const userRef = (id: string): EntityRef => ({ entity: 'user', id });
export const postRef = (id: string): EntityRef => ({ entity: 'post', id });
export const commentRef = (id: string): EntityRef => ({ entity: 'comment', id });
