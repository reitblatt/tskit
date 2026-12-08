// App-side effects of moderation decisions coming back from Coop, plus the
// reporter / author notifications they trigger. Every function here must be
// idempotent: Coop may deliver the same decision more than once and sends no
// delivery id.

import { newId, now, tx } from './db.js';

export function makeModeration({ db, mapper, outbox, policiesById }) {
  const q = {
    post: db.prepare('SELECT * FROM posts WHERE id = ?'),
    comment: db.prepare('SELECT * FROM comments WHERE id = ?'),
    user: db.prepare('SELECT * FROM users WHERE id = ?'),
  };
  const notifyStmt = db.prepare(
    'INSERT INTO notifications (user_id, kind, message, link, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const notify = (userId, kind, message, link = null) => notifyStmt.run(userId, kind, message, link, now());

  const policyNames = (policies) =>
    (policies ?? []).map((p) => p.name ?? policiesById[p.id]?.name).filter(Boolean).join(', ') || 'our community guidelines';

  function describe(kind, id) {
    if (kind === 'post') {
      const p = q.post.get(id);
      return p ? { label: `your post "${p.title}"`, ownerId: p.author_id, link: `/posts/${p.id}`, title: `the post "${p.title}"` } : null;
    }
    if (kind === 'comment') {
      const c = q.comment.get(id);
      return c
        ? { label: 'your comment', ownerId: c.author_id, link: `/posts/${c.post_id}#${c.id}`, title: 'a comment' }
        : null;
    }
    const u = q.user.get(id);
    return u ? { label: 'your account', ownerId: u.id, link: `/users/${u.username}`, title: `the user @${u.username}` } : null;
  }

  /**
   * Close open reports against a target and tell each reporter the outcome.
   * Only reports already accepted by Coop ('submitted') are resolved: a report
   * still waiting in the outbox will create (or join) a new Coop job and get
   * its own decision.
   */
  function resolveReports(kind, id, resolution, policies) {
    const open = db
      .prepare(`SELECT * FROM reports WHERE target_kind = ? AND target_id = ? AND status = 'submitted'`)
      .all(kind, id);
    const d = describe(kind, id);
    for (const r of open) {
      db.prepare(`UPDATE reports SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ? AND status = 'submitted'`).run(
        resolution,
        now(),
        r.id,
      );
      const what = d?.title ?? 'the content you reported';
      notify(
        r.reporter_id,
        'report_resolved',
        resolution === 'actioned'
          ? `Thanks for your report. We reviewed ${what} and took action for violating ${policyNames(policies)}.`
          : `Thanks for your report. We reviewed ${what} and found it does not violate our guidelines.`,
        '/reports',
      );
    }
    return open.length;
  }

  function recordAction({ effect, coopActionId, kind, id, subjectUserId, payload }) {
    // Same effect on the same target that hasn't been reversed => already applied.
    const existing = db
      .prepare(
        `SELECT * FROM moderation_actions WHERE effect = ? AND target_kind = ? AND target_id = ? AND reversed_at IS NULL`,
      )
      .get(effect, kind, id);
    if (existing) return { action: existing, isNew: false };
    const action = {
      id: newId('mod'),
      effect,
      coop_action_id: coopActionId,
      target_kind: kind,
      target_id: id,
      subject_user_id: subjectUserId ?? null,
      policies_json: JSON.stringify(payload.policies ?? []),
      decision_reason: payload.decisionReason ?? payload.custom?.reason ?? null,
      actor_email: payload.actorEmail ?? null,
      created_at: now(),
    };
    db.prepare(
      `INSERT INTO moderation_actions (id, effect, coop_action_id, target_kind, target_id, subject_user_id, policies_json, decision_reason, actor_email, created_at)
       VALUES (:id, :effect, :coop_action_id, :target_kind, :target_id, :subject_user_id, :policies_json, :decision_reason, :actor_email, :created_at)`,
    ).run(action);
    return { action, isNew: true };
  }

  const effects = {
    'remove-content'(kind, id, payload) {
      if (kind !== 'post' && kind !== 'comment') return 'ignored: remove-content on non-content';
      const row = q[kind].get(id);
      if (!row) return 'ignored: unknown item';
      const { action, isNew } = recordAction({ effect: 'remove-content', coopActionId: payload.action.id, kind, id, subjectUserId: row.author_id, payload });
      if (!row.removed_at) {
        db.prepare(`UPDATE ${kind}s SET removed_at = ?, removal_id = ? WHERE id = ?`).run(now(), action.id, id);
      }
      if (isNew) {
        notify(
          row.author_id,
          'content_removed',
          `${payload.rules?.length && !payload.actorEmail ? 'Our automated filters' : 'A moderator'} removed ${describe(kind, id).label} for violating ${policyNames(payload.policies)}. You can appeal this decision.`,
          `/appeals/new?action=${action.id}`,
        );
      }
      resolveReports(kind, id, 'actioned', payload.policies);
      return isNew ? 'removed' : 'already removed';
    },

    'suspend-user'(kind, id, payload) {
      if (kind !== 'user') return 'ignored: suspend-user on non-user';
      const user = q.user.get(id);
      if (!user) return 'ignored: unknown user';
      const { action, isNew } = recordAction({ effect: 'suspend-user', coopActionId: payload.action.id, kind, id, subjectUserId: id, payload });
      if (!user.suspended_at) {
        db.prepare(`UPDATE users SET suspended_at = ?, suspension_reason = ? WHERE id = ?`).run(now(), policyNames(payload.policies), id);
        // Keep Coop's copy of the user item current.
        outbox.enqueue('item', id, { items: [mapper.userItem(q.user.get(id))] });
      }
      if (isNew) {
        notify(id, 'account_suspended', `Your account was suspended for violating ${policyNames(payload.policies)}. You can appeal this decision.`, `/appeals/new?action=${action.id}`);
      }
      resolveReports('user', id, 'actioned', payload.policies);
      return isNew ? 'suspended' : 'already suspended';
    },

    'warn-user'(kind, id, payload) {
      const d = describe(kind, id);
      if (!d) return 'ignored: unknown item';
      const userId = kind === 'user' ? id : (payload.creator?.id ?? d.ownerId);
      // Warnings are not deduped by target: two separate warnings are legit.
      // Exact redeliveries are caught by the webhook dedupe window.
      notify(userId, 'warning', `Warning from the moderators about ${d.label}: please follow our rules on ${policyNames(payload.policies)}.`, d.link);
      resolveReports(kind, id, 'actioned', payload.policies);
      return 'warned';
    },
  };

  return {
    notify,

    /** Action webhook: payload per docs/api/actions.md. */
    applyAction(effect, payload) {
      const fn = effects[effect];
      if (!fn) return `ignored: unknown effect ${effect}`;
      const kind = mapper.kindFor(payload.item?.typeId);
      if (!kind) return `ignored: unknown item type ${payload.item?.typeId}`;
      return tx(db, () => fn(kind, payload.item.id, payload));
    },

    /** "Ignore" decision callback: { id, typeId, data } (no reporters, no job id). */
    applyIgnore(payload) {
      const kind = mapper.kindFor(payload.typeId);
      if (!kind) return `ignored: unknown item type ${payload.typeId}`;
      const n = tx(db, () => resolveReports(kind, payload.id, 'no_violation', []));
      return `resolved ${n} report(s) as no violation`;
    },

    /** Appeal decision callback. */
    applyAppealDecision(payload) {
      return tx(db, () => {
        const appeal = db.prepare('SELECT * FROM appeals WHERE id = ?').get(payload.appealId);
        if (!appeal) return 'ignored: unknown appeal';
        if (appeal.status === 'accepted' || appeal.status === 'rejected') return `already ${appeal.status}`;
        const action = db.prepare('SELECT * FROM moderation_actions WHERE id = ?').get(appeal.moderation_action_id);
        const d = describe(action.target_kind, action.target_id);
        if (payload.appealDecision === 'ACCEPT') {
          if (!action.reversed_at) {
            db.prepare('UPDATE moderation_actions SET reversed_at = ? WHERE id = ?').run(now(), action.id);
            if (action.effect === 'remove-content') {
              db.prepare(`UPDATE ${action.target_kind}s SET removed_at = NULL, removal_id = NULL WHERE id = ? AND removal_id = ?`).run(
                action.target_id,
                action.id,
              );
            } else if (action.effect === 'suspend-user') {
              db.prepare('UPDATE users SET suspended_at = NULL, suspension_reason = NULL WHERE id = ?').run(action.target_id);
              outbox.enqueue('item', action.target_id, { items: [mapper.userItem(q.user.get(action.target_id))] });
            }
          }
          db.prepare(`UPDATE appeals SET status = 'accepted', decided_at = ? WHERE id = ?`).run(now(), appeal.id);
          notify(appeal.user_id, 'appeal_accepted', `Your appeal was accepted and ${d?.label ?? 'the decision'} has been restored.`, d?.link);
          return 'appeal accepted; action reversed';
        }
        db.prepare(`UPDATE appeals SET status = 'rejected', decided_at = ? WHERE id = ?`).run(now(), appeal.id);
        notify(appeal.user_id, 'appeal_rejected', `Your appeal was reviewed and the original decision on ${d?.label ?? 'your content'} stands.`, '/account');
        return 'appeal rejected';
      });
    },
  };
}
