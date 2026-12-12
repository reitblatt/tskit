// Anyone sees a published post's image; its author also while held, blocked or removed.
export default defineEventHandler(async (event) => {
  const post = await prisma.post.findUnique({ where: { id: getRouterParam(event, 'id') } });
  const user = await currentUser(event);
  const canSee = post?.imageFile && post.imageMime && (post.status === 'published' || (post.authorId === user?.id && post.status !== 'deleted'));
  if (!canSee) throw createError({ statusCode: 404 });
  setHeaders(event, { 'content-type': post.imageMime!, 'cache-control': 'private, no-store' });
  return media.read(post.imageFile!);
});
