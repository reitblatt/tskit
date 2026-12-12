// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop are @tskit/core and @tskit/media.
import { fileURLToPath } from 'node:url';

import type { FactoryProvider } from '@nestjs/common';
import { getDataSourceToken } from '@nestjs/typeorm';
import { extOf } from '@tskit-examples/shared/app';
import { createTrustSafety, type EffectContext, type EntityRef, type HookOptions } from '@tskit/core';
import { hmaMedia } from '@tskit/media';
import { type DataSource, EntityManager, In } from 'typeorm';

import config from '../../tskit.config.js';
import { Comment } from '../entities/comment.entity.js';
import { Post, type PostStatus } from '../entities/post.entity.js';
import { User } from '../entities/user.entity.js';
import { env } from '../env.js';
import { CoopSync } from './coop-sync.service.js';
import { MediaStore } from './media-store.service.js';
import { typeormStorage } from './typeorm-storage.js';

import { TRUST_SAFETY } from './trust-safety.token.js';
export type TrustSafety = ReturnType<typeof makeTrustSafety>;

function makeTrustSafety(dataSource: DataSource, sync: CoopSync, media: MediaStore) {
  // Hooks get the transaction the library runs in as { tx }: query through it when it is set.
  const em = ({ tx }: HookOptions = {}) => (tx instanceof EntityManager ? tx : dataSource.manager);
  const refs = (entity: string, rows: { id: string }[]) => rows.map((r) => ({ entity, id: r.id }));
  const recent = (o: HookOptions, entity: typeof Post | typeof Comment, column: 'postId' | 'authorId', value: string, take: number) =>
    em(o)
      .createQueryBuilder(entity, 'x')
      .select('x.id', 'id')
      .where(`x.${column} = :value`, { value })
      .andWhere("x.status <> 'deleted'")
      .orderBy('x.createdAt', 'DESC')
      .limit(take)
      .getRawMany<{ id: string }>();

  // Effects are idempotent status transitions; anything else (a deleted post, say) stays put.
  const move =
    (to: PostStatus, from: PostStatus[]) =>
    ({ ref }: EffectContext) =>
      dataSource.manager.update(ref.entity === 'post' ? Post : Comment, { id: ref.id, status: In(from) }, { status: to as never });
  /** Sets the user's suspension and queues the new version for Coop, in one transaction. */
  const setSuspended =
    (suspended: boolean) =>
    ({ ref }: EffectContext) =>
      dataSource.transaction(async (tx) => {
        const user = await tx.findOneByOrFail(User, { id: ref.id });
        if (Boolean(user.suspendedAt) !== suspended) await tx.update(User, ref.id, { suspendedAt: suspended ? new Date() : null });
        await sync.queue(ref, { tx });
      });

  return createTrustSafety({
    config,
    configDir: fileURLToPath(new URL('../..', import.meta.url)),
    storage: typeormStorage(dataSource),
    // The worker process runs tskit's poller (reports, appeals); web-only processes don't.
    delivery: { intervalMs: env.worker ? 1000 : false },
    load: {
      user: async (id, o) => {
        const u = await em(o).findOneBy(User, { id });
        return u && { username: u.username, bio: u.bio, joinedAt: u.createdAt.toISOString(), suspended: Boolean(u.suspendedAt) };
      },
      post: async (id, o) => {
        const p = await em(o).findOneBy(Post, { id });
        return (
          p && {
            title: p.title,
            body: p.body,
            image: p.imageFile && p.imageMime ? extOf(p.imageMime) : undefined,
            author: p.authorId,
            createdAt: p.createdAt.toISOString(),
            url: `${env.appUrl}/posts/${p.id}`,
            deleted: p.status === 'deleted',
          }
        );
      },
      comment: async (id, o) => {
        const c = await em(o).findOneBy(Comment, { id });
        return (
          c && {
            body: c.body,
            author: c.authorId,
            post: c.postId,
            createdAt: c.createdAt.toISOString(),
            url: `${env.appUrl}/posts/${c.postId}#${c.id}`,
            deleted: c.status === 'deleted',
          }
        );
      },
    },
    relations: {
      thread: async (postRef, _entity, o) => refs('comment', (await recent(o, Comment, 'postId', postRef.id, 20)).reverse()),
      byCreator: async (userRef, o) => [
        ...refs('post', await recent(o, Post, 'authorId', userRef.id, 5)),
        ...refs('comment', await recent(o, Comment, 'authorId', userRef.id, 5)),
      ],
    },
    describe: { user: (u) => `@${String(u.username)}` },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    // `value` is the loader's `image` field: the file extension.
    mediaUrl: (ref, _field, ext) => media.signer.url(ref.id, String(ext)),
    // Called when a `bank:` action bans a post's image.
    media: hmaMedia({
      read: async (ref: EntityRef) => {
        const post = await dataSource.manager.findOneByOrFail(Post, { id: ref.id });
        if (!post.imageFile) throw new Error(`${ref.entity}:${ref.id} has no image`);
        return media.read(post.imageFile);
      },
    }),
    // Only what readers can see is reportable.
    canReport: async ({ target, data }, o) =>
      !data.deleted && (target.entity === 'user' || (await em(o).findOneBy(target.entity === 'post' ? Post : Comment, { id: target.id }))?.status === 'published'),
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

/**
 * `TRUST_SAFETY`: the tskit instance, ready (its tables migrated, Coop state loaded). It starts
 * tskit's poller in worker processes.
 */
export const trustSafetyProvider: FactoryProvider<TrustSafety> = {
  provide: TRUST_SAFETY,
  inject: [getDataSourceToken(), CoopSync, MediaStore],
  async useFactory(dataSource: DataSource, sync: CoopSync, media: MediaStore) {
    const ts = makeTrustSafety(dataSource, sync, media);
    // The tskit tables: an app could put `tskit migrations sql` into a TypeORM migration instead.
    await ts.storage.migrate();
    await ts.ready();
    return ts;
  },
};
