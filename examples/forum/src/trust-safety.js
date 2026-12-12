// The forum's trust & safety wiring: how to load each entity for Coop, and what each
// moderation decision does to forum data. Everything else (reports, appeals, webhooks,
// notifications, delivery to Coop) is @tskit/core.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTrustSafety } from '@tskit/core';
import { kyselyStorage } from '@tskit/kysely';
import { fromKysely, PgBoss } from 'pg-boss';

import config from '../tskit.config.js';
import { now } from './db.js';

export const SYNC_QUEUE = 'tskit-sync';

/**
 * pg-boss on the forum's database, with the queue that sends items to Coop (docs/design-storage.md
 * §10 A): one waiting and one active job per item (`stately`), retried with backoff for about 16
 * hours, then moved to the dead-letter queue. A job that fails while another job for the same item
 * holds the retry slot goes to the dead-letter queue at once: such entries are noise, as the retrying
 * job sends the item's current version. `tskit doctor` shows items whose syncs keep failing.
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
 * The forum's one call site for "send this item to Coop once the write commits": every write path
 * calls it inside its transaction, and the job commits or rolls back with the write.
 */
export const syncToCoop = (boss, tx, ref) =>
  boss.send(SYNC_QUEUE, { entity: ref.entity, id: ref.id }, { singletonKey: `${ref.entity}:${ref.id}`, db: fromKysely(tx) });

/** The worker: loads the item's current version and sends it. A throw retries the job. */
export const workSyncQueue = (boss, ts) =>
  // pg-boss's shortest poll: a new item reaches Coop soon after the write that queued it.
  boss.work(SYNC_QUEUE, { pollingIntervalSeconds: 0.5 }, async ([job]) => {
    await ts.syncItem(ts.ref(job.data.entity, job.data.id));
  });

/** `worker`: this process runs the sync worker and tskit's poller (reports, appeals); web-only processes don't. */
export function makeTrustSafety({ db, appUrl, boss, worker = true }) {
  // Hooks get the transaction the library runs in as { tx }: query through it when it is set.
  const q = (tx) => tx ?? db;
  const byId = (tx, table, id) => q(tx).selectFrom(table).selectAll().where('id', '=', id).executeTakeFirst();
  const table = { post: 'posts', comment: 'comments' };
  const refs = (entity, rows) => rows.map((r) => ({ entity, id: r.id }));
  const recent = (tx, from, column, value, limit) =>
    q(tx).selectFrom(from).select('id').where(column, '=', value).where('deleted_at', 'is', null).orderBy('created_at', 'desc').limit(limit).execute();

  /** Sets the user's suspension and sends the new version to Coop, in one transaction. */
  const setSuspended = (ref, suspended) =>
    db.transaction().execute(async (tx) => {
      await tx
        .updateTable('users')
        .set({ suspended_at: suspended ? (eb) => eb.fn.coalesce('suspended_at', eb.val(now())) : null })
        .where('id', '=', ref.id)
        .execute();
      await syncToCoop(boss, tx, ref);
    });

  return createTrustSafety({
    config,
    configDir: join(dirname(fileURLToPath(import.meta.url)), '..'),
    storage: kyselyStorage(db),
    delivery: { intervalMs: worker ? 1000 : false },
    load: {
      user: async (id, { tx }) => {
        const u = await byId(tx, 'users', id);
        return u && { username: u.username, bio: u.bio, joinedAt: u.created_at, suspended: Boolean(u.suspended_at) };
      },
      post: async (id, { tx }) => {
        const p = await byId(tx, 'posts', id);
        return p && { title: p.title, body: p.body, author: p.author_id, createdAt: p.created_at, url: `${appUrl}/posts/${p.id}`, deleted: Boolean(p.deleted_at) };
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
            deleted: Boolean(c.deleted_at),
          }
        );
      },
    },
    relations: {
      thread: async (post, _entity, { tx }) => refs('comment', (await recent(tx, 'comments', 'post_id', post.id, 20)).reverse()),
      byCreator: async (user, { tx }) => [
        ...refs('post', await recent(tx, 'posts', 'author_id', user.id, 5)),
        ...refs('comment', await recent(tx, 'comments', 'author_id', user.id, 5)),
      ],
    },
    describe: { user: (u) => `@${u.username}` },
    // Only what readers can see is reportable.
    canReport: async ({ target, data }, { tx }) => !data.deleted && (target.entity === 'user' || !(await byId(tx, table[target.entity], target.id))?.removed_at),
    effects: {
      remove: ({ ref }) =>
        db
          .updateTable(table[ref.entity])
          .set({ removed_at: (eb) => eb.fn.coalesce('removed_at', eb.val(now())) })
          .where('id', '=', ref.id)
          .execute(),
      restore: ({ ref }) => db.updateTable(table[ref.entity]).set({ removed_at: null }).where('id', '=', ref.id).execute(),
      suspend: ({ ref }) => setSuspended(ref, true),
      unsuspend: ({ ref }) => setSuspended(ref, false),
      // warn: the library's notification is the whole effect.
    },
  });
}
