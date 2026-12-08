// The forum's trust & safety wiring: how to load each entity for Coop, and what each
// moderation decision does to forum data. Everything else (reports, appeals, webhooks,
// notifications, delivery to Coop) is @tskit/core.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTrustSafety, sqliteStorage } from '@tskit/core';

import config from '../tskit.config.js';
import { now } from './db.js';

export function makeTrustSafety({ db, appUrl }) {
  const get = {
    user: db.prepare('SELECT * FROM users WHERE id = ?'),
    post: db.prepare('SELECT * FROM posts WHERE id = ?'),
    comment: db.prepare('SELECT * FROM comments WHERE id = ?'),
  };
  const table = { post: 'posts', comment: 'comments' };
  const refs = (entity, rows) => rows.map((r) => ({ entity, id: r.id }));

  return createTrustSafety({
    config,
    configDir: join(dirname(fileURLToPath(import.meta.url)), '..'),
    storage: sqliteStorage(db),
    load: {
      user: (id) => {
        const u = get.user.get(id);
        return u && { username: u.username, bio: u.bio, joinedAt: u.created_at, suspended: Boolean(u.suspended_at) };
      },
      post: (id) => {
        const p = get.post.get(id);
        return (
          p && { title: p.title, body: p.body, author: p.author_id, createdAt: p.created_at, url: `${appUrl}/posts/${p.id}`, deleted: Boolean(p.deleted_at) }
        );
      },
      comment: (id) => {
        const c = get.comment.get(id);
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
      thread: (post) =>
        refs('comment', db.prepare('SELECT id FROM comments WHERE post_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 20').all(post.id).reverse()),
      byCreator: (user) => [
        ...refs('post', db.prepare('SELECT id FROM posts WHERE author_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 5').all(user.id)),
        ...refs('comment', db.prepare('SELECT id FROM comments WHERE author_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 5').all(user.id)),
      ],
    },
    describe: { user: (u) => `@${u.username}` },
    // Only what readers can see is reportable.
    canReport: ({ target, data }) => !data.deleted && (target.entity === 'user' || !get[target.entity].get(target.id)?.removed_at),
    effects: {
      remove: ({ ref }) => db.prepare(`UPDATE ${table[ref.entity]} SET removed_at = COALESCE(removed_at, ?) WHERE id = ?`).run(now(), ref.id),
      restore: ({ ref }) => db.prepare(`UPDATE ${table[ref.entity]} SET removed_at = NULL WHERE id = ?`).run(ref.id),
      suspend: ({ ref, ts }) => {
        db.prepare('UPDATE users SET suspended_at = COALESCE(suspended_at, ?) WHERE id = ?').run(now(), ref.id);
        return ts.submit(ref);
      },
      unsuspend: ({ ref, ts }) => {
        db.prepare('UPDATE users SET suspended_at = NULL WHERE id = ?').run(ref.id);
        return ts.submit(ref);
      },
      // warn: the library's notification is the whole effect.
    },
  });
}
