import type { Prisma } from '../generated/prisma/client';

/** Posts with their author's username, as the pages show them. */
export const withAuthor = { include: { author: { select: { username: true } } } } satisfies Prisma.PostDefaultArgs;

export const postView = (p: Prisma.PostGetPayload<typeof withAuthor>) => ({
  id: p.id,
  authorId: p.authorId,
  username: p.author.username,
  title: p.title,
  body: p.body,
  hasImage: p.imageFile !== null,
  status: p.status,
  createdAt: p.createdAt.toISOString(),
  edited: p.editedAt !== null,
});
