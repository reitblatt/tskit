export default defineEventHandler(async (event) => {
  const user = await prisma.user.findUnique({ where: { username: getRouterParam(event, 'username', { decode: true }) } });
  if (!user) throw createError({ statusCode: 404, statusMessage: 'No such user' });
  const posts = await prisma.post.findMany({ ...withAuthor, where: { authorId: user.id, status: 'published' }, orderBy: { createdAt: 'desc' } });
  return {
    user: { id: user.id, username: user.username, bio: user.bio, joinedAt: user.createdAt.toISOString(), suspended: user.suspendedAt !== null },
    posts: posts.map(postView),
  };
});
