// The forum's trust & safety wiring: how to load each entity for Coop, and what each
// moderation decision does to forum data. Everything else (reports, appeals, webhooks,
// notifications, delivery to Coop) is @tskit/core.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTrustSafety } from '@tskit/core';
import { kyselyStorage } from '@tskit/kysely';

import config from '../tskit.config.js';
import { now } from './db.js';

/**
 * The forum's one call site for "send this item to Coop once the write commits": every write path
 * calls it inside its transaction. It uses tskit's built-in fallback (a row the poller drains). An
 * app with a job queue swaps this body for its own job, e.g. pg-boss in the same transaction:
 * `boss.send('tskit-sync', ref, { singletonKey: \`${ref.entity}:${ref.id}\`, db: fromKysely(tx) })`
 * with a worker calling `ts.syncItem(ref)` (docs/design-storage.md §10 A).
 */
export const syncToCoop = (ts, tx, ref) => ts.enqueueSync(ref, { tx });

export function makeTrustSafety({ db, appUrl }) {
  // Hooks get the transaction the library runs in as { tx }: query through it when it is set.
  const q = (tx) => tx ?? db;
  const byId = (tx, table, id) => q(tx).selectFrom(table).selectAll().where('id', '=', id).executeTakeFirst();
  const table = { post: 'posts', comment: 'comments' };
  const refs = (entity, rows) => rows.map((r) => ({ entity, id: r.id }));
  const recent = (tx, from, column, value, limit) =>
    q(tx).selectFrom(from).select('id').where(column, '=', value).where('deleted_at', 'is', null).orderBy('created_at', 'desc').limit(limit).execute();

  /** Sets the user's suspension and sends the new version to Coop, in one transaction. */
  const setSuspended = (ts, ref, suspended) =>
    db.transaction().execute(async (tx) => {
      await tx
        .updateTable('users')
        .set({ suspended_at: suspended ? (eb) => eb.fn.coalesce('suspended_at', eb.val(now())) : null })
        .where('id', '=', ref.id)
        .execute();
      await syncToCoop(ts, tx, ref);
    });

  return createTrustSafety({
    config,
    configDir: join(dirname(fileURLToPath(import.meta.url)), '..'),
    storage: kyselyStorage(db),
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
      suspend: ({ ref, ts }) => setSuspended(ts, ref, true),
      unsuspend: ({ ref, ts }) => setSuspended(ts, ref, false),
      // warn: the library's notification is the whole effect.
    },
  });
}
