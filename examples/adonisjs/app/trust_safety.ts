// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop are @tskit/core and @tskit/media.
import { appUrl } from '#start/env'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { extOf } from '@tskit-examples/shared/app'
import { createTrustSafety, type EffectContext, type HookOptions } from '@tskit/core'
import { hmaMedia } from '@tskit/media'

import config from '../tskit.config.js'
import { syncToCoop } from '#jobs/sync_to_coop'
import Comment from '#models/comment'
import Post from '#models/post'
import User from '#models/user'
import { lucidStorage } from '#services/lucid_storage'
import { media, signer } from '#services/media'

const iso = (d: { toUTC(): { toISO(): string | null } } | null) => d?.toUTC().toISO() ?? undefined
const client = ({ tx }: HookOptions) => ({ client: tx as TransactionClientContract | undefined })
const MODEL = { post: Post, comment: Comment }
const refs = (entity: string, rows: { id: string }[]) => rows.map((r) => ({ entity, id: r.id }))
const recent = (model: typeof Post | typeof Comment, column: string, value: string, limit: number, opts: HookOptions) =>
  model.query(client(opts)).select('id').where(column, value).whereNot('status', 'deleted').orderBy('created_at', 'desc').limit(limit)

/** Effects are idempotent status transitions; anything else (a deleted post, say) stays put. */
const move =
  (to: string, from: string[]) =>
  ({ ref }: EffectContext) =>
    MODEL[ref.entity as keyof typeof MODEL].query().where('id', ref.id).whereIn('status', from).update({ status: to })

/** Sets the user's suspension and queues the new version for Coop, in one transaction. */
const setSuspended =
  (suspended: boolean) =>
  ({ ref }: EffectContext) =>
    db.transaction(async (trx) => {
      await User.query({ client: trx })
        .where('id', ref.id)
        .update({ suspended_at: suspended ? db.raw('coalesce(suspended_at, now())') : null })
      await syncToCoop(trx, ref)
    })

/** `worker`: this process runs tskit's poller (reports, appeals); web-only processes don't. */
export function makeTrustSafety({ worker }: { worker: boolean }) {
  return createTrustSafety({
    config,
    // `.tskit/state.json` (written by `tskit sync`) next to tskit.config.js: the example's directory.
    configDir: process.cwd(),
    storage: lucidStorage(db),
    delivery: { intervalMs: worker ? 1000 : false },
    load: {
      user: async (id, opts) => {
        const u = await User.find(id, client(opts))
        return u && { username: u.username, bio: u.bio, joinedAt: iso(u.createdAt), suspended: Boolean(u.suspendedAt) }
      },
      post: async (id, opts) => {
        const p = await Post.find(id, client(opts))
        return (
          p && {
            title: p.title,
            body: p.body,
            image: p.imageFile && p.imageMime ? extOf(p.imageMime) : undefined,
            author: p.authorId,
            createdAt: iso(p.createdAt),
            url: `${appUrl}/posts/${p.id}`,
            deleted: p.status === 'deleted',
          }
        )
      },
      comment: async (id, opts) => {
        const c = await Comment.find(id, client(opts))
        return (
          c && {
            body: c.body,
            author: c.authorId,
            post: c.postId,
            createdAt: iso(c.createdAt),
            url: `${appUrl}/posts/${c.postId}#${c.id}`,
            deleted: c.status === 'deleted',
          }
        )
      },
    },
    relations: {
      thread: async (postRef, _entity, opts) => refs('comment', (await recent(Comment, 'post_id', postRef.id, 20, opts)).reverse()),
      byCreator: async (userRef, opts) => [
        ...refs('post', await recent(Post, 'author_id', userRef.id, 5, opts)),
        ...refs('comment', await recent(Comment, 'author_id', userRef.id, 5, opts)),
      ],
    },
    describe: { user: (u) => `@${u.username}` },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    mediaUrl: (ref, _field, ext) => signer.url(ref.id, String(ext)),
    // Called when a `bank:` action bans a post's image.
    media: hmaMedia({ read: async (ref) => media.read((await Post.findOrFail(ref.id)).imageFile!) }),
    // Only what readers can see is reportable.
    canReport: async ({ target, data }, opts) =>
      !data.deleted && (target.entity === 'user' || (await MODEL[target.entity as keyof typeof MODEL].find(target.id, client(opts)))?.status === 'published'),
    effects: {
      remove: move('removed', ['published', 'held']),
      restore: move('published', ['removed', 'blocked', 'held']),
      hold: move('held', ['published']),
      approve: move('published', ['held', 'removed', 'blocked']),
      suspend: setSuspended(true),
      unsuspend: setSuspended(false),
      // warn: the library's notification is the whole effect.
    },
  })
}

export type AppTrustSafety = ReturnType<typeof makeTrustSafety>
