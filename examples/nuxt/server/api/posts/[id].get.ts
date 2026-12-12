// A post and its comments. Readers see published posts and placeholders for removed and deleted
// ones; authors also see their held and blocked posts. Anything else is a 404.
// The text of a deleted post or comment, and of a removed one to anyone but its author, never
// leaves the server: the page's data is in the SSR payload and served here as JSON.
export default defineEventHandler(async (event) => {
  const post = await prisma.post.findUnique({ ...withAuthor, where: { id: getRouterParam(event, 'id') } });
  const user = await currentUser(event);
  if (!post || (post.authorId !== user?.id && ['held', 'blocked'].includes(post.status))) throw createError({ statusCode: 404, statusMessage: 'Not found' });
  const comments = await prisma.comment.findMany({ where: { postId: post.id }, include: { author: { select: { username: true } } }, orderBy: { createdAt: 'asc' } });
  const hidden = (status: string, authorId: string) => status === 'deleted' || (status === 'removed' && authorId !== user?.id);
  return {
    post: hidden(post.status, post.authorId) ? { ...postView(post), title: null, body: null, hasImage: false } : postView(post),
    comments: comments.map((c) => ({
      id: c.id,
      authorId: c.authorId,
      username: c.author.username,
      body: hidden(c.status, c.authorId) ? null : c.body,
      status: c.status,
      createdAt: c.createdAt.toISOString(),
    })),
  };
});
