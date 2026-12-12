import { prisma } from './db';

const withAuthor = { author: { select: { username: true } } } as const;

export const getPost = (id: string) => prisma.post.findUnique({ where: { id }, include: withAuthor });
export type PostWithAuthor = NonNullable<Awaited<ReturnType<typeof getPost>>>;

export const publishedPosts = (where: { authorId?: string } = {}, take?: number) =>
  prisma.post.findMany({ where: { ...where, status: 'published' }, include: withAuthor, orderBy: { createdAt: 'desc' }, take });

/** Readers see published posts and placeholders for removed and deleted ones; authors also see their held and blocked posts. */
export const visible = (post: { authorId: string; status: string } | null, userId?: string) =>
  Boolean(post) && (post!.authorId === userId || !['held', 'blocked'].includes(post!.status));
