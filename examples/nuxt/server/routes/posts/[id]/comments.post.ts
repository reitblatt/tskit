import { newId } from '@tskit-examples/shared/app';

export default defineEventHandler(async (event) => {
  const user = await currentUser(event);
  if (!user) return sendRedirect(event, '/login', 302);
  await requireActive(event, user);
  const post = await prisma.post.findUnique({ where: { id: getRouterParam(event, 'id') } });
  if (!post || post.status !== 'published') throw createError({ statusCode: 404 });
  const body = (await readBody<Record<string, string>>(event)).body?.trim();
  if (!body) return back(event, `/posts/${post.id}`, 'Comment is empty');
  const ts = await useTrustSafety();
  const comment = { id: newId('c'), postId: post.id, authorId: user.id, body, status: 'published' };
  await prisma.$transaction(async (tx) => {
    await tx.comment.create({ data: comment });
    await syncToCoop(ts, tx, ts.ref('comment', comment.id));
  });
  return sendRedirect(event, `/posts/${post.id}#${comment.id}`, 302);
});
