// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop are @tskit/core and @tskit/media.
import { fileURLToPath } from 'node:url';

import { extOf, now } from '@tskit-examples/shared/app';
import { createTrustSafety, sqlStorage } from '@tskit/core';
import { hmaMedia } from '@tskit/media';
import { and, desc, eq, inArray, is, ne, sql } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';

import config from '../../../tskit.config.js';
import { comments, posts, users } from './db/schema.js';

/** tskit's SQL (`$1`, `$2`, ...) as a Drizzle `sql` object, so it runs on any Drizzle handle: the pool or a transaction. */
const toDrizzle = (text, params) => sql.join(text.split(/\$(\d+)/).map((part, i) => (i % 2 ? sql.param(params[Number(part) - 1]) : sql.raw(part))));

/**
 * tskit's storage on Drizzle: its SQL runs through `db.execute()`, and a tskit call given `{ tx }`
 * (a Drizzle transaction, `db.transaction(async (tx) => ...)`) runs on that transaction's
 * connection, so it commits or rolls back with the app's write. Hooks get the transactions tskit
 * opens as Drizzle transactions too.
 */
export const drizzleExecutor = (db) => ({
  dialect: 'postgres',
  multipleConnections: true,
  query: async (text, params, { tx } = {}) => (await (tx ?? db).execute(toDrizzle(text, params))).rows,
  transaction: (fn) => db.transaction(fn, { isolationLevel: 'read committed' }),
  isTransaction: (handle) => is(handle, PgTransaction),
  isolationOf: async (tx) => (await tx.execute(sql`SHOW transaction_isolation`)).rows[0].transaction_isolation,
  isRetryable: (e) => ['40001', '40P01'].includes(e?.code ?? e?.cause?.code),
});

const TABLE = { post: posts, comment: comments };

/** `worker`: this process runs tskit's poller (items, reports, appeals); web-only processes don't. */
export function makeTrustSafety({ db, appUrl, signer, media, worker }) {
  // Hooks get the transaction the library runs in as { tx }: query through it when it is set.
  const q = (tx) => tx ?? db;
  const byId = async (tx, table, id) => (await q(tx).select().from(table).where(eq(table.id, id)).limit(1))[0];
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
    ({ ref }) => {
      const table = TABLE[ref.entity];
      return db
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
    configDir: fileURLToPath(new URL('../../..', import.meta.url)),
    storage: sqlStorage(drizzleExecutor(db)),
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

/**
 * The app's one call site for "send this item to Coop once the write commits": every write path
 * calls it inside its Drizzle transaction, so the queued sync commits or rolls back with the write.
 * tskit's poller sends it.
 */
export const syncToCoop = (ts, tx, ref) => ts.enqueueSync(ref, { tx });
