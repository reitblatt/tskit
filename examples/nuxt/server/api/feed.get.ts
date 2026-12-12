export default defineEventHandler(async () => {
  const posts = await prisma.post.findMany({ ...withAuthor, where: { status: 'published' }, orderBy: { createdAt: 'desc' }, take: 50 });
  return posts.map(postView);
});
