export default defineEventHandler(async (event) => {
  const user = await currentUser(event);
  if (!user) return sendRedirect(event, '/login', 302);
  const post = await prisma.post.findUnique({ where: { id: getRouterParam(event, 'id') } });
  if (!post || post.authorId !== user.id) throw createError({ statusCode: 404 });
  if (post.status !== 'deleted') {
    const ts = await useTrustSafety();
    await prisma.$transaction(async (tx) => {
      await tx.post.update({ where: { id: post.id }, data: { status: 'deleted', imageFile: null } });
      await syncToCoop(ts, tx, ts.ref('post', post.id));
    });
    if (post.imageFile) media.delete(post.imageFile);
  }
  return back(event, '/me', 'Post deleted');
});
