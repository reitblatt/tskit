// [glue] The app's T&S orchestration: upload gate, Coop submission, and mapping Coop decisions
// (action webhooks, "ignore" callbacks, appeal decisions) to app state + uploader notifications.
// This file is the bulk of what a T&S library would replace.
import crypto from 'node:crypto';
import { now, newId } from '../db.js';
import * as hma from './hma.js';
import { photoToCoopItem, userToCoopItem } from './coopClient.js';

export const STATUS_LABEL = {
  published: 'Published',
  held: 'Under review (only visible to you)',
  blocked: 'Blocked: matches a known prohibited image',
  removed: 'Removed by moderators',
  deleted: 'Deleted',
};

export class Moderation {
  constructor({ db, media, outbox, cfg, env, log = console }) {
    Object.assign(this, { db, media, outbox, cfg, env, log });
  }

  // ------------------------------------------------------------------ outbound

  onSignup(user) {
    this.outbox.enqueue('item', userToCoopItem(user, this.cfg));
  }

  /**
   * Pre-publish gate. Synchronous HMA lookup against this app's banks, then async Coop submission.
   * Returns the photo row. Policy if HMA is unreachable: fail *open to held* (owner-only), never
   * publish unchecked, never reject the upload outright.
   */
  async upload({ user, bytes, mime, caption }) {
    const id = newId('p');
    const file = this.media.save(id, bytes, mime);
    const ts = now();
    let status = 'published';
    let reason = null;
    const t0 = Date.now();
    let matchedBanks = [];
    try {
      const bankNames = [this.cfg.banks.knownBad.hmaName, this.cfg.banks.needsReview.hmaName];
      ({ matchedBanks } = await hma.lookupImage(this.env.hmaUrl, bytes, bankNames));
      if (matchedBanks.includes(this.cfg.banks.knownBad.hmaName)) {
        status = 'blocked';
        reason = 'Matches a known prohibited image';
      } else if (matchedBanks.includes(this.cfg.banks.needsReview.hmaName)) {
        status = 'held';
        reason = 'Pending review';
      }
    } catch (e) {
      this.log.error('[upload] HMA lookup failed, holding photo:', e.message);
      status = 'held';
      reason = 'Pending automated checks';
    }
    const hmaMs = Date.now() - t0;
    this.db
      .prepare(`INSERT INTO photos (id, owner_id, file, mime, caption, status, status_reason, created_at, updated_at, hma_check_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, user.id, file, mime, caption ?? '', status, reason, ts, ts, hmaMs);
    this.#event({ photoId: id, source: 'hma-sync', effect: status, outcome: 'applied', payload: { matchedBanks, hmaMs } }, `hma-sync:${id}`);
    if (status === 'blocked') this.notify(user.id, id, 'blocked', 'Your photo was not published: it matches an image that is not allowed.');
    if (status === 'held') this.notify(user.id, id, 'held', 'Your photo is being reviewed and is only visible to you for now.');

    // Always tell Coop, including blocked uploads: Coop's rules apply strikes, keep the audit trail,
    // and route holds into review. The rule outcome comes back later as webhooks.
    const photo = this.getPhoto(id);
    this.outbox.enqueue('item', photoToCoopItem(photo, this.media.signedUrl(id, file), this.cfg));
    return photo;
  }

  report({ reporter, photo, reason }) {
    const id = newId('r');
    this.db.prepare('INSERT INTO reports (id, photo_id, reporter_id, reason, created_at) VALUES (?, ?, ?, ?, ?)').run(id, photo.id, reporter.id, reason ?? '', now());
    this.outbox.enqueue('report', {
      reporter: { kind: 'user', typeId: this.cfg.itemTypes.user, id: reporter.id },
      reportedAt: now(),
      reportedForReason: { reason: reason || 'No reason given' },
      reportedItem: photoToCoopItem(photo, this.media.signedUrl(photo.id, photo.file), this.cfg),
    });
    return id;
  }

  appeal({ user, photo, reason }) {
    const enforcement = photo.last_enforcement ? JSON.parse(photo.last_enforcement) : null;
    if (!enforcement) throw new Error('Nothing to appeal yet: no moderation action has been recorded for this photo');
    const pending = this.db.prepare(`SELECT id FROM appeals WHERE photo_id = ? AND status = 'pending'`).get(photo.id);
    if (pending) return pending.id;
    const id = newId('a');
    this.db.prepare(`INSERT INTO appeals (id, photo_id, user_id, reason, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`).run(id, photo.id, user.id, reason ?? '', now());
    this.outbox.enqueue('appeal', {
      appealId: id,
      appealedBy: { typeId: this.cfg.itemTypes.user, id: user.id },
      appealedAt: now(),
      actionedItem: photoToCoopItem(photo, this.media.signedUrl(photo.id, photo.file), this.cfg),
      actionsTaken: [enforcement.actionId],
      appealReason: reason || undefined,
      violatingPolicies: (enforcement.policies ?? []).map((p) => ({ id: p.id })),
    });
    this.notify(user.id, photo.id, 'appeal-submitted', 'Your appeal was submitted.');
    return id;
  }

  deleteByOwner(photo) {
    if (photo.file) this.media.delete(photo.file);
    this.#setStatus(photo.id, 'deleted', 'Deleted by owner', { file: null });
  }

  // ------------------------------------------------------------------ inbound (webhooks)

  /**
   * Action webhook (docs/api/actions.md). `custom.effect` was set per action in setup-coop.js.
   * Returns { status, outcome } where status is the HTTP status to answer Coop with.
   * Coop retries only 5xx (≈2 s total), never 4xx, so unknown items get a 200 no-op.
   */
  async handleAction(body, rawBody) {
    const effect = body?.custom?.effect;
    const itemId = body?.item?.id;
    const typeId = body?.item?.typeId;
    const human = Boolean(body.actorEmail);
    // No event id in the payload; the raw body is the best dedupe key we have.
    const dedupe = `action:${sha(rawBody)}`;
    if (this.#seen(dedupe)) return { status: 200, outcome: 'noop:duplicate' };

    if (effect === 'suspendUploader') {
      const userId = typeId === this.cfg.itemTypes.user ? itemId : body.creator?.id;
      const outcome = this.#suspend(userId, body);
      this.#event({ photoId: typeId === this.cfg.itemTypes.photo ? itemId : null, source: 'coop-action', effect, outcome, payload: body }, dedupe);
      return { status: 200, outcome };
    }

    if (typeId !== this.cfg.itemTypes.photo) {
      this.#event({ source: 'coop-action', effect, outcome: 'noop:wrong-item-type', payload: body }, dedupe);
      return { status: 200, outcome: 'noop:wrong-item-type' };
    }
    const photo = this.getPhoto(itemId);
    let outcome;
    if (!photo) outcome = 'noop:unknown-photo';
    else if (photo.status === 'deleted') outcome = 'noop:deleted-by-owner';
    else if (!human && photo.human_decided_at) outcome = 'noop:human-decision-wins';
    else {
      switch (effect) {
        case 'remove':
          outcome = this.#takeDown(photo, body, human);
          break;
        case 'removeAndBan':
          outcome = this.#takeDown(photo, body, human);
          outcome += '; ' + (await this.#bank(photo));
          break;
        case 'hold':
          if (photo.status === 'published') {
            this.#setStatus(photo.id, 'held', 'Pending review');
            this.notify(photo.owner_id, photo.id, 'held', 'Your photo is being reviewed and is only visible to you for now.');
            outcome = 'applied';
          } else outcome = `noop:already-${photo.status}`;
          break;
        case 'approve':
          outcome = this.#restore(photo, human, 'approved by a moderator');
          break;
        default:
          outcome = `noop:unknown-effect:${effect}`;
      }
    }
    this.#event({ photoId: itemId, source: 'coop-action', effect, outcome, payload: body }, dedupe);
    return { status: 200, outcome };
  }

  /** "Ignore" decision in the review console = the content is fine. Body: { id, typeId, data }. */
  handleIgnore(body, rawBody) {
    const dedupe = `ignore:${sha(rawBody)}`;
    if (this.#seen(dedupe)) return { status: 200, outcome: 'noop:duplicate' };
    const photo = body?.typeId === this.cfg.itemTypes.photo ? this.getPhoto(body.id) : null;
    let outcome;
    if (!photo) outcome = 'noop:unknown-photo';
    else if (photo.status === 'held') outcome = this.#restore(photo, true, 'reviewed, no violation');
    else {
      // e.g. a reported published photo was reviewed and left up
      this.db.prepare('UPDATE photos SET human_decided_at = ? WHERE id = ?').run(now(), photo.id);
      outcome = `noop:already-${photo.status}`;
    }
    this.#event({ photoId: body?.id, source: 'coop-ignore', effect: 'ignore', outcome, payload: body }, dedupe);
    return { status: 200, outcome };
  }

  /** Appeal decision callback: { appealId, item, appealedBy, appealDecision: ACCEPT|REJECT }. */
  handleAppealDecision(body, rawBody) {
    const dedupe = `appeal:${body?.appealId}:${body?.appealDecision}`;
    if (this.#seen(dedupe)) return { status: 200, outcome: 'noop:duplicate' };
    const appeal = this.db.prepare('SELECT * FROM appeals WHERE id = ?').get(body?.appealId);
    const photo = appeal && this.getPhoto(appeal.photo_id);
    let outcome;
    if (!appeal || !photo) outcome = 'noop:unknown-appeal';
    else {
      const accepted = body.appealDecision === 'ACCEPT';
      this.db.prepare('UPDATE appeals SET status = ?, decided_at = ? WHERE id = ?').run(accepted ? 'accepted' : 'rejected', now(), appeal.id);
      if (accepted) {
        outcome = photo.status === 'deleted' ? 'noop:deleted-by-owner' : this.#restore(photo, true, 'appeal accepted', { silent: true });
        this.notify(photo.owner_id, photo.id, 'appeal-accepted', 'Your appeal was accepted and your photo has been restored.');
      } else {
        outcome = 'applied:appeal-rejected';
        this.notify(photo.owner_id, photo.id, 'appeal-rejected', 'Your appeal was reviewed and the decision stands.');
      }
    }
    this.#event({ photoId: appeal?.photo_id, source: 'coop-appeal', effect: body?.appealDecision, outcome, payload: body }, dedupe);
    return { status: 200, outcome };
  }

  // ------------------------------------------------------------------ helpers

  getPhoto(id) {
    return this.db.prepare('SELECT * FROM photos WHERE id = ?').get(id);
  }

  notify(userId, photoId, kind, message) {
    this.db.prepare('INSERT INTO notifications (user_id, photo_id, kind, message, created_at) VALUES (?, ?, ?, ?, ?)').run(userId, photoId, kind, message, now());
  }

  #takeDown(photo, body, human) {
    const enforcement = JSON.stringify({ actionId: body.action?.id, policies: body.policies ?? [] });
    this.db.prepare('UPDATE photos SET last_enforcement = ? WHERE id = ?').run(enforcement, photo.id);
    if (human) this.db.prepare('UPDATE photos SET human_decided_at = ? WHERE id = ?').run(now(), photo.id);
    if (photo.status === 'removed' || photo.status === 'blocked') return `noop:already-${photo.status}`;
    const policy = body.policies?.[0]?.name;
    this.#setStatus(photo.id, 'removed', policy ? `Violates: ${policy}` : 'Removed by moderators');
    this.notify(photo.owner_id, photo.id, 'removed', `Your photo was removed${policy ? ` for violating "${policy}"` : ''}. You can appeal from My photos.`);
    return 'applied';
  }

  #restore(photo, human, why, { silent = false } = {}) {
    if (human) this.db.prepare('UPDATE photos SET human_decided_at = ? WHERE id = ?').run(now(), photo.id);
    if (photo.status === 'published') return 'noop:already-published';
    this.#setStatus(photo.id, 'published', null);
    if (!silent) this.notify(photo.owner_id, photo.id, 'published', `Your photo is now public (${why}).`);
    return 'applied';
  }

  async #bank(photo) {
    if (photo.banked_at) return 'bank:noop-already-banked';
    if (!photo.file) return 'bank:noop-no-file';
    // [gap:coop] Coop can't add content to a bank; the app pushes the bytes to HMA itself.
    // If this throws, answer 5xx so Coop retries the whole webhook (the take-down part is idempotent).
    await hma.addImageToBank(this.env.hmaUrl, this.cfg.banks.knownBad.hmaName, this.media.read(photo.file), {
      content_id: `photo:${photo.id}`,
    });
    this.db.prepare('UPDATE photos SET banked_at = ? WHERE id = ?').run(now(), photo.id);
    return 'bank:applied';
  }

  #suspend(userId, body) {
    const user = userId && this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user) return 'noop:unknown-user';
    if (user.status === 'suspended') return 'noop:already-suspended';
    this.db.prepare(`UPDATE users SET status = 'suspended' WHERE id = ?`).run(userId);
    const why = body.policies?.[0]?.name;
    this.notify(userId, null, 'suspended', `Your account has been suspended${why ? ` for violating "${why}"` : ''}.`);
    return 'applied';
  }

  #setStatus(id, status, reason, extra = {}) {
    const sets = ['status = ?', 'status_reason = ?', 'updated_at = ?', ...Object.keys(extra).map((k) => `${k} = ?`)];
    this.db.prepare(`UPDATE photos SET ${sets.join(', ')} WHERE id = ?`).run(status, reason, now(), ...Object.values(extra), id);
  }

  #seen(key) {
    return Boolean(this.db.prepare('SELECT 1 FROM moderation_events WHERE dedupe_key = ?').get(key));
  }

  #event({ photoId = null, source, effect = null, outcome, payload }, dedupeKey) {
    this.db
      .prepare('INSERT OR IGNORE INTO moderation_events (dedupe_key, photo_id, source, effect, outcome, payload, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(dedupeKey, photoId, source, effect, outcome, JSON.stringify(payload), now());
    this.log.info?.(`[moderation] ${source} ${effect ?? ''} ${photoId ?? ''} -> ${outcome}`);
  }
}

const sha = (buf) => crypto.createHash('sha256').update(buf ?? '').digest('hex');
