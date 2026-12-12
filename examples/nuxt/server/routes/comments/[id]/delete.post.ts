export default defineEventHandler(async (event) => {
  const user = await currentUser(event);
  if (!user) return sendRedirect(event, '/login', 302);
  const comment = await prisma.comment.findUnique({ where: { id: getRouterParam(event, 'id') } });
  if (!comment || comment.authorId !== user.id) throw createError({ statusCode: 404 });
  const ts = await useTrustSafety();
  await prisma.$transaction(async (tx) => {
    await tx.comment.updateMany({ where: { id: comment.id, status: { not: 'deleted' } }, data: { status: 'deleted' } });
    await syncToCoop(ts, tx, ts.ref('comment', comment.id));
  });
  return back(event, `/posts/${comment.postId}`, 'Comment deleted');
});
