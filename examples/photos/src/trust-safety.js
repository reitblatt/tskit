// Snapshare's trust & safety wiring: what a photo or user looks like to Coop, where HMA and
// moderators fetch images, and what each moderation decision does to app data. Webhooks,
// the upload gate, banks, reports, appeals, notifications and delivery are @tskit.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTrustSafety, sqliteStorage } from '@tskit/core';
import { hmaMedia } from '@tskit/media';

import config from '../tskit.config.js';
import { now } from './db.js';

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const extOf = (mime) => EXT[mime] ?? 'bin';

export function makeTrustSafety({ db, media, signer }) {
  const getUser = db.prepare('SELECT * FROM users WHERE id = ?');
  const getPhoto = db.prepare('SELECT * FROM photos WHERE id = ?');
  // Effects are idempotent status transitions; anything else (e.g. a blocked or deleted photo) stays put.
  const move = (to, from) => {
    const stmt = db.prepare(`UPDATE photos SET status = ?, updated_at = ? WHERE id = ? AND status IN (${from.map(() => '?').join(', ')})`);
    return ({ ref }) => stmt.run(to, now(), ref.id, ...from);
  };
  const setUser = (status) => ({ ref }) => db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, ref.id);

  return createTrustSafety({
    config,
    configDir: join(dirname(fileURLToPath(import.meta.url)), '..'),
    storage: sqliteStorage(db),
    load: {
      user: (id) => {
        const u = getUser.get(id);
        return u && { name: u.username, joinedAt: u.created_at };
      },
      photo: (id) => {
        const p = getPhoto.get(id);
        return p && { image: extOf(p.mime), caption: p.caption, owner: p.owner_id, uploadedAt: p.created_at, deleted: p.status === 'deleted' };
      },
    },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    mediaUrl: (ref, field, ext) => signer.url(ref.id, ext),
    media: hmaMedia({ read: (ref) => media.read(getPhoto.get(ref.id).file) }),
    canReport: ({ target }) => target.entity !== 'photo' || getPhoto.get(target.id)?.status === 'published',
    effects: {
      hold: move('held', ['published']),
      approve: move('published', ['held', 'removed', 'blocked']),
      remove: move('removed', ['published', 'held']),
      restore: move('published', ['removed', 'blocked', 'held']),
      suspend: setUser('suspended'),
      unsuspend: setUser('active'),
    },
  });
}
