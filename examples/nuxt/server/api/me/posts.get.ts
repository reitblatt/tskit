// "My posts": every own post but deleted ones, each with the decision its author can appeal or has appealed.
export default defineEventHandler(async (event) => {
  const user = await requireUser(event);
  const ts = await useTrustSafety();
  const posts = await prisma.post.findMany({ ...withAuthor, where: { authorId: user.id, status: { not: 'deleted' } }, orderBy: { createdAt: 'desc' } });
  return Promise.all(
    posts.map(async (p) => {
      const decision = (await ts.status(ts.ref('post', p.id))).enforcements.find((e) => e.canAppeal || e.appeal);
      return { ...postView(p), decision: decision?.id ?? null };
    }),
  );
});
