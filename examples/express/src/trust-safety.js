// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop are @tskit/core and @tskit/media.
import { fileURLToPath } from 'node:url';

import { extOf, now } from '@tskit-examples/shared/app';
import { createTrustSafety } from '@tskit/core';
import { kyselyStorage } from '@tskit/kysely';
import { hmaMedia } from '@tskit/media';
import { fromKysely, PgBoss } from 'pg-boss';

import config from '../tskit.config.js';

export const SYNC_QUEUE = 'tskit-sync';

/**
 * pg-boss on the app's database, with the queue that sends items to Coop: one waiting and one
 * active job per item (`stately`), retried with backoff for about 16 hours, then moved to the
 * dead-letter queue. A job that fails while another job for the same item holds the retry slot
 * goes to the dead-letter queue at once: the retrying job sends the item's current version anyway.
 * `tskit doctor` shows items whose syncs keep failing.
 */
export async function startQueue(databaseUrl) {
  const boss = new PgBoss({ connectionString: databaseUrl, max: 4 });
  boss.on('error', (e) => console.error('[pg-boss]', e));
  await boss.start();
  await boss.createQueue(`${SYNC_QUEUE}-dlq`);
  await boss.createQueue(SYNC_QUEUE, { policy: 'stately', retryLimit: 100, retryBackoff: true, retryDelayMax: 600, deadLetter: `${SYNC_QUEUE}-dlq` });
  return boss;
}

/**
 * The app's one call site for "send this item to Coop once the write commits": every write path
 * calls it inside its transaction, so the job commits or rolls back with the write.
 */
export const syncToCoop = (boss, tx, ref) =>
  boss.send(SYNC_QUEUE, { entity: ref.entity, id: ref.id }, { singletonKey: `${ref.entity}:${ref.id}`, db: fromKysely(tx) });

/** The worker: loads the item's current version and sends it. A throw retries the job. */
export const workSyncQueue = (boss, ts) =>
  // pg-boss's shortest poll: a new item reaches Coop soon after the write that queued it.
  boss.work(SYNC_QUEUE, { pollingIntervalSeconds: 0.5 }, async ([job]) => {
    await ts.syncItem(ts.ref(job.data.entity, job.data.id));
  });

const TABLE = { post: 'posts', comment: 'comments' };

/** `worker`: this process runs tskit's poller (reports, appeals); web-only processes don't. */
export function makeTrustSafety({ db, appUrl, boss, signer, media, worker }) {
  // Hooks get the transaction the library runs in as { tx }: query through it when it is set.
  const q = (tx) => tx ?? db;
  const byId = (tx, table, id) => q(tx).selectFrom(table).selectAll().where('id', '=', id).executeTakeFirst();
  const refs = (entity, rows) => rows.map((r) => ({ entity, id: r.id }));
  const recent = (tx, from, column, value, limit) =>
    q(tx).selectFrom(from).select('id').where(column, '=', value).where('status', '!=', 'deleted').orderBy('created_at', 'desc').limit(limit).execute();

  // Effects are idempotent status transitions; anything else (a deleted post, say) stays put.
  const move =
    (to, from) =>
    ({ ref }) =>
      db.updateTable(TABLE[ref.entity]).set({ status: to }).where('id', '=', ref.id).where('status', 'in', from).execute();
  /** Sets the user's suspension and queues the new version for Coop, in one transaction. */
  const setSuspended = (suspended) => (ctx) =>
    db.transaction().execute(async (tx) => {
      await tx
        .updateTable('users')
        .set({ suspended_at: suspended ? (eb) => eb.fn.coalesce('suspended_at', eb.val(now())) : null })
        .where('id', '=', ctx.ref.id)
        .execute();
      await syncToCoop(boss, tx, ctx.ref);
    });

  return createTrustSafety({
    config,
    configDir: fileURLToPath(new URL('..', import.meta.url)),
    storage: kyselyStorage(db),
    delivery: { intervalMs: worker ? 1000 : false },
    load: {
      user: async (id, { tx }) => {
        const u = await byId(tx, 'users', id);
        return u && { username: u.username, bio: u.bio, joinedAt: u.created_at, suspended: Boolean(u.suspended_at) };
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
          c && { body: c.body, author: c.author_id, post: c.post_id, createdAt: c.created_at, url: `${appUrl}/posts/${c.post_id}#${c.id}`, deleted: c.status === 'deleted' }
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
    media: hmaMedia({ read: async (ref) => media.read((await byId(undefined, 'posts', ref.id)).image_file) }),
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
