// Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire.
export default defineEventHandler(async (event) => {
  const id = useMediaSigner().verifyRequest(getRouterParam(event, 'file', { decode: true }) ?? '', getQuery(event));
  if (!id) throw createError({ statusCode: 403 });
  const post = await prisma.post.findUnique({ where: { id } });
  if (!post?.imageFile || !post.imageMime) throw createError({ statusCode: 404 });
  setHeaders(event, { 'content-type': post.imageMime, 'cache-control': 'private, no-store' });
  return media.read(post.imageFile);
});
