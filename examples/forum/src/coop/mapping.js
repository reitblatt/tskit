// Maps forum entities to Coop items ({ id, typeId, data }) and back.
// Coop identifies an item by (id, typeId); we use the app's own primary keys
// as Coop item ids, so no id-mapping table is needed.

export function makeMapper({ coopConfig, appUrl }) {
  const T = coopConfig.itemTypes;
  const kindByTypeId = Object.fromEntries(Object.entries(T).map(([kind, id]) => [id, kind]));

  const userRef = (userId) => ({ id: userId, typeId: T.user });

  return {
    typeIdFor: (kind) => T[kind],
    /** Coop typeId -> 'user' | 'post' | 'comment' (undefined if not ours). */
    kindFor: (typeId) => kindByTypeId[typeId],

    userItem: (u) => ({
      id: u.id,
      typeId: T.user,
      data: {
        username: u.username,
        bio: u.bio ?? '',
        joinedAt: u.created_at,
        suspended: Boolean(u.suspended_at),
      },
    }),

    postItem: (p) => ({
      id: p.id,
      typeId: T.post,
      data: {
        title: p.title,
        body: p.body,
        author: userRef(p.author_id),
        createdAt: p.created_at,
        url: `${appUrl}/posts/${p.id}`,
        deleted: Boolean(p.deleted_at),
      },
    }),

    commentItem: (c) => ({
      id: c.id,
      typeId: T.comment,
      data: {
        body: c.body,
        author: userRef(c.author_id),
        post: { id: c.post_id, typeId: T.post },
        createdAt: c.created_at,
        url: `${appUrl}/posts/${c.post_id}#${c.id}`,
        deleted: Boolean(c.deleted_at),
      },
    }),
  };
}
