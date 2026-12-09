// Snapshare's trust & safety wiring: what a photo or user looks like to Coop, where HMA and
// moderators fetch images, and what each moderation decision does to app data. Webhooks,
// the upload gate, banks, reports, appeals, notifications and delivery are @tskit.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTrustSafety } from '@tskit/core';
import { kyselyStorage } from '@tskit/kysely';
import { hmaMedia } from '@tskit/media';

import config from '../tskit.config.js';
import { now } from './db.js';

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const extOf = (mime) => EXT[mime] ?? 'bin';

export function makeTrustSafety({ db, media, signer }) {
  // Hooks get the transaction the library runs in as { tx }: on SQLite it holds the only
  // connection, so a query on `db` would wait for it.
  const byId = (tx, table, id) => (tx ?? db).selectFrom(table).selectAll().where('id', '=', id).executeTakeFirst();
  // Effects are idempotent status transitions; anything else (e.g. a blocked or deleted photo) stays put.
  const move =
    (to, from) =>
    ({ ref }) =>
      db.updateTable('photos').set({ status: to, updated_at: now() }).where('id', '=', ref.id).where('status', 'in', from).execute();
  const setUser =
    (status) =>
    ({ ref }) =>
      db.updateTable('users').set({ status }).where('id', '=', ref.id).execute();

  return createTrustSafety({
    config,
    configDir: join(dirname(fileURLToPath(import.meta.url)), '..'),
    storage: kyselyStorage(db),
    load: {
      user: async (id, { tx }) => {
        const u = await byId(tx, 'users', id);
        return u && { name: u.username, joinedAt: u.created_at };
      },
      photo: async (id, { tx }) => {
        const p = await byId(tx, 'photos', id);
        return p && { image: extOf(p.mime), caption: p.caption, owner: p.owner_id, uploadedAt: p.created_at, deleted: p.status === 'deleted' };
      },
    },
    // Coop, HMA and moderators fetch images unauthenticated; held and blocked ones must not be public.
    mediaUrl: (ref, field, ext) => signer.url(ref.id, ext),
    // Called when a `bank:` action banks a photo, outside any transaction on SQLite.
    media: hmaMedia({ read: async (ref) => media.read((await byId(undefined, 'photos', ref.id)).file) }),
    canReport: async ({ target }, { tx }) => target.entity !== 'photo' || (await byId(tx, 'photos', target.id))?.status === 'published',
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
