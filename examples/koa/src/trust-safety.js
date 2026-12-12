// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// what each moderation decision does to app data, and the graphile-worker job that sends items to
// Coop. Reports, appeals, webhooks, the upload gate, banks, notifications and delivery are
// @tskit/core and @tskit/media.
import { fileURLToPath } from 'node:url';

import { extOf, now } from '@tskit-examples/shared/app';
import { createTrustSafety, sqlStorage } from '@tskit/core';
import { hmaMedia } from '@tskit/media';
import { Logger, run, runMigrations } from 'graphile-worker';

import config from '../tskit.config.js';
import { knexExecutor } from './db.js';

const SYNC_TASK = 'tskit_sync';

// graphile-worker logs every job at info level; keep warnings and errors.
const logger = new Logger(() => (level, message) => {
  if (level === 'error' || level === 'warning') console.error(`[graphile-worker] ${message}`);
});

/** graphile-worker's schema (`graphile_worker`) in the app's database: every process adds jobs, so every process installs it. */
export const migrateQueue = (connectionString) => runMigrations({ connectionString, logger });

/**
 * The app's one call site for "send this item to Coop once the write commits": every write path
 * calls it with its Knex transaction, so the job commits or rolls back with the write. The job key
 * keeps one waiting job per item (a new write replaces it); a job already running keeps going and
 * the new one runs after. Failures retry with exponential backoff (graphile-worker's default, 25 attempts).
 */
export const syncToCoop = (trx, ref) =>
  trx.raw("SELECT graphile_worker.add_job(?, json_build_object('entity', ?::text, 'id', ?::text), job_key => ?)", [SYNC_TASK, ref.entity, ref.id, `${ref.entity}:${ref.id}`]);

/** The worker: loads the item's current version and sends it. A throw retries the job. */
export const startSyncWorker = (connectionString, ts) =>
  run({
    connectionString,
    logger,
    concurrency: 4,
    noHandleSignals: true,
    taskList: {
      [SYNC_TASK]: async ({ entity, id }) => ts.syncItem(ts.ref(entity, id)),
    },
  });

const TABLE = { post: 'posts', comment: 'comments' };

/** `worker`: this process runs tskit's poller (reports, appeals); web-only processes don't. */
export function makeTrustSafety({ db, appUrl, signer, media, worker }) {
  // Hooks get the transaction the library runs in as { tx }: query through it when it is set.
  const q = (tx) => tx ?? db;
  const byId = (tx, table, id) => q(tx)(table).where({ id }).first();
  const refs = (entity, rows) => rows.map((r) => ({ entity, id: r.id }));
  const recent = (tx, from, column, value, limit) => q(tx)(from).select('id').where(column, value).whereNot('status', 'deleted').orderBy('created_at', 'desc').limit(limit);

  // Effects are idempotent status transitions; anything else (a deleted post, say) stays put.
  const move =
    (to, from) =>
    ({ ref }) =>
      db(TABLE[ref.entity]).where('id', ref.id).whereIn('status', from).update({ status: to });
  /** Sets the user's suspension and queues the new version for Coop, in one transaction. */
  const setSuspended = (suspended) => (ctx) =>
    db.transaction(async (trx) => {
      await trx('users')
        .where('id', ctx.ref.id)
        .update({
          suspended_at: suspended ? trx.raw('coalesce(suspended_at, ?)', [now()]) : null,
        });
      await syncToCoop(trx, ctx.ref);
    });

  return createTrustSafety({
    config,
    configDir: fileURLToPath(new URL('..', import.meta.url)),
    storage: sqlStorage(knexExecutor(db)),
    delivery: { intervalMs: worker ? 1000 : false },
    load: {
      user: async (id, { tx }) => {
        const u = await byId(tx, 'users', id);
        return (
          u && {
            username: u.username,
            bio: u.bio,
            joinedAt: u.created_at,
            suspended: Boolean(u.suspended_at),
          }
        );
      },
      post: async (id, { tx }) => {
        const p = await byId(tx, 'posts', id);
        return (
          p && {
            title: p.title,
            body: p.body,
            image: p.image_file ? extOf(p.image_mime) : undefined,
            author: p.author_id,
            createdAt: p.created_at,
            url: `${appUrl}/posts/${p.id}`,
            deleted: p.status === 'deleted',
          }
        );
      },
      comment: async (id, { tx }) => {
        const c = await byId(tx, 'comments', id);
        return (
          c && {
            body: c.body,
            author: c.author_id,
            post: c.post_id,
            createdAt: c.created_at,
            url: `${appUrl}/posts/${c.post_id}#${c.id}`,
            deleted: c.status === 'deleted',
          }
        );
      },
    },
    relations: {
      thread: async (postRef, _entity, { tx }) => refs('comment', (await recent(tx, 'comments', 'post_id', postRef.id, 20)).reverse()),
      byCreator: async (userRef, { tx }) => [
        ...refs('post', await recent(tx, 'posts', 'author_id', userRef.id, 5)),
        ...refs('comment', await recent(tx, 'comments', 'author_id', userRef.id, 5)),
      ],
    },
    describe: { user: (u) => `@${u.username}` },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    mediaUrl: (ref, _field, ext) => signer.url(ref.id, ext),
    // Called when a `bank:` action bans a post's image.
    media: hmaMedia({
      read: async (ref) => media.read((await byId(undefined, 'posts', ref.id)).image_file),
    }),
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
}
