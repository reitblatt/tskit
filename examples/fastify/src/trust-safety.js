// The app's trust & safety wiring: how each entity looks to Coop, where Coop and HMA fetch images,
// and what each moderation decision does to app data. Reports, appeals, webhooks, the upload gate,
// banks, notifications and delivery to Coop are @tskit/core and @tskit/media.
//
// A plugin: `app.ts` for the routes, and `app.syncToCoop(tx, ref)`, the one place writes queue an
// item for Coop. tskit's own poller sends the queued items (no job queue).
import { fileURLToPath } from 'node:url';

import { extOf, now } from '@tskit-examples/shared/app';
import { createTrustSafety, sqlStorage } from '@tskit/core';
import { hmaMedia } from '@tskit/media';
import fp from 'fastify-plugin';

import config from '../tskit.config.js';

/** tskit's storage on @fastify/postgres: its SQL runs on the app's pool, and `{ tx }` joins an `app.transact()` transaction. */
const pgExecutor = (app) => ({
  dialect: 'postgres',
  multipleConnections: true,
  query: async (text, params, { tx } = {}) => (await (tx ?? app.pg).query(text, params)).rows,
  transaction: (fn) =>
    app.transact(async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      return fn(client);
    }),
  isTransaction: (handle) => app.inTransaction(handle),
  isolationOf: async (tx) => (await tx.query('SHOW transaction_isolation')).rows[0].transaction_isolation,
  isRetryable: (e) => ['40001', '40P01'].includes(e?.code),
});

const TABLE = { post: 'posts', comment: 'comments' };

/** `worker`: this process runs tskit's poller (items, reports, appeals); web-only processes don't. */
export default fp(
  async function trustSafety(app, { appUrl, signer, media, worker }) {
    // Hooks get the transaction the library runs in as { tx }: query through it when it is set.
    const one = async (tx, sql, params) => (await (tx ?? app.pg).query(sql, params)).rows[0];
    const byId = (tx, table, id) => one(tx, `SELECT * FROM ${table} WHERE id = $1`, [id]);
    const refs = (entity, rows) => rows.map((r) => ({ entity, id: r.id }));
    const recent = async (tx, table, column, value, limit) =>
      (await (tx ?? app.pg).query(`SELECT id FROM ${table} WHERE ${column} = $1 AND status <> 'deleted' ORDER BY created_at DESC LIMIT $2`, [value, limit])).rows;

    /** Queues the item for Coop in the write's transaction: it is sent once that commits, or never. */
    const syncToCoop = (tx, ref) => ts.enqueueSync(ref, { tx });

    // Effects are idempotent status transitions; anything else (a deleted post, say) stays put.
    const move =
      (to, from) =>
      ({ ref }) =>
        app.pg.query(`UPDATE ${TABLE[ref.entity]} SET status = $1 WHERE id = $2 AND status = ANY($3)`, [to, ref.id, from]);
    /** Sets the user's suspension and queues the new version for Coop, in one transaction. */
    const setSuspended = (suspended) => (ctx) =>
      app.transact(async (tx) => {
        await tx.query('UPDATE users SET suspended_at = CASE WHEN $2 THEN coalesce(suspended_at, $3) END WHERE id = $1', [ctx.ref.id, suspended, now()]);
        await syncToCoop(tx, ctx.ref);
      });

    const ts = createTrustSafety({
      config,
      configDir: fileURLToPath(new URL('..', import.meta.url)),
      storage: sqlStorage(pgExecutor(app)),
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

    // The tskit tables: an app with its own migration tool applies `tskit migrations sql` instead.
    await ts.storage.migrate();
    await ts.ready();
    app.decorate('ts', ts);
    app.decorate('syncToCoop', syncToCoop);
    // Finishes in-flight sends to Coop; runs before @fastify/postgres closes the pool.
    app.addHook('onClose', () => ts.close());
  },
  { name: 'trust-safety', dependencies: ['db'] },
);
