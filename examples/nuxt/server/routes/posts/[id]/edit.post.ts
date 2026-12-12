// Only published posts can be edited: an author could otherwise swap in worse content after review.
export default defineEventHandler(async (event) => {
  const user = await currentUser(event);
  if (!user) return sendRedirect(event, '/login', 302);
  await requireActive(event, user);
  const post = await prisma.post.findUnique({ where: { id: getRouterParam(event, 'id') } });
  if (!post || post.authorId !== user.id || post.status !== 'published') throw createError({ statusCode: 404 });
  const form = await readLimitedForm(event);
  const title = formText(form, 'title')?.trim();
  const body = formText(form, 'body')?.trim();
  if (!title || !body) return back(event, `/posts/${post.id}/edit`, 'Title and body are required');
  const ts = await useTrustSafety();
  await prisma.$transaction(async (tx) => {
    await tx.post.updateMany({ where: { id: post.id, status: 'published' }, data: { title, body, editedAt: new Date() } });
    await syncToCoop(ts, tx, ts.ref('post', post.id));
  });
  return sendRedirect(event, `/posts/${post.id}`, 302);
});
