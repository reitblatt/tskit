// Builds Coop Report / Appeal API payloads from forum rows.
// docs: ~/coop/docs/api/report.md, appeal.md

export function makeSubmissions({ db, mapper, policyIdFor }) {
  const get = {
    post: db.prepare('SELECT * FROM posts WHERE id = ?'),
    comment: db.prepare('SELECT * FROM comments WHERE id = ?'),
    user: db.prepare('SELECT * FROM users WHERE id = ?'),
  };
  const itemFor = (kind, row) =>
    kind === 'post' ? mapper.postItem(row) : kind === 'comment' ? mapper.commentItem(row) : mapper.userItem(row);

  /** Snapshot of the target as a Coop item, or null if it no longer exists. */
  function targetItem(kind, id) {
    const row = get[kind].get(id);
    return row ? itemFor(kind, row) : null;
  }

  /** Context shown to the moderator next to the reported item. */
  function context(kind, row) {
    if (kind === 'comment') {
      // The surrounding comments on the same post, chronological, as the
      // "thread"; the reported comment is tagged via reportedItemsInThread.
      const thread = db
        .prepare(`SELECT * FROM comments WHERE post_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 20`)
        .all(row.post_id)
        .reverse();
      const post = get.post.get(row.post_id);
      return {
        reportedItemThread: thread.map((c) => mapper.commentItem(c)),
        reportedItemsInThread: [{ id: row.id, typeId: mapper.typeIdFor('comment') }],
        additionalItems: post ? [mapper.postItem(post)] : [],
      };
    }
    if (kind === 'user') {
      // The user's recent posts/comments. Coop drops non-CONTENT
      // additionalItems from the review job, so only content goes here.
      const posts = db.prepare(`SELECT * FROM posts WHERE author_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 5`).all(row.id);
      const comments = db.prepare(`SELECT * FROM comments WHERE author_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 5`).all(row.id);
      return { additionalItems: [...posts.map(mapper.postItem), ...comments.map(mapper.commentItem)] };
    }
    return {};
  }

  return {
    targetItem,

    buildReport(report) {
      const row = get[report.target_kind].get(report.target_id);
      return {
        reporter: { kind: 'user', typeId: mapper.typeIdFor('user'), id: report.reporter_id },
        reportedAt: report.created_at,
        reportedForReason: { policyId: policyIdFor(report.policy_key), reason: report.reason || undefined },
        reportedItem: itemFor(report.target_kind, row),
        ...context(report.target_kind, row),
      };
    },

    buildAppeal(appeal, action) {
      const actioned = targetItem(action.target_kind, action.target_id);
      return {
        appealId: appeal.id,
        appealedBy: { id: appeal.user_id, typeId: mapper.typeIdFor('user') },
        appealedAt: appeal.created_at,
        actionedItem: actioned,
        actionsTaken: [action.coop_action_id],
        appealReason: appeal.reason,
        violatingPolicies: JSON.parse(action.policies_json).map((p) => ({ id: p.id })),
      };
    },
  };
}
