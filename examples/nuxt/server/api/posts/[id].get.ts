// A post and its comments. Readers see published posts and placeholders for removed and deleted
// ones; authors also see their held and blocked posts. Anything else is a 404.
export default defineEventHandler(async (event) => {
  const post = await prisma.post.findUnique({ ...withAuthor, where: { id: getRouterParam(event, 'id') } });
  const user = await currentUser(event);
  if (!post || (post.authorId !== user?.id && ['held', 'blocked'].includes(post.status))) throw createError({ statusCode: 404, statusMessage: 'Not found' });
  const comments = await prisma.comment.findMany({ where: { postId: post.id }, include: { author: { select: { username: true } } }, orderBy: { createdAt: 'asc' } });
  return {
    post: postView(post),
    comments: comments.map((c) => ({ id: c.id, authorId: c.authorId, username: c.author.username, body: c.body, status: c.status, createdAt: c.createdAt.toISOString() })),
  };
});
