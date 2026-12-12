// A new post: multipart `title`, `body` and an optional `image`, which goes through the upload gate.
import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, POST_CREATED, sniffImage } from '@tskit-examples/shared/app';

type Status = keyof typeof POST_CREATED;

export default defineEventHandler(async (event) => {
  const user = await currentUser(event);
  if (!user) return sendRedirect(event, '/login', 302);
  await requireActive(event, user);
  // The image, plus a little room for the other fields and the multipart framing.
  if (Number(getHeader(event, 'content-length') ?? 0) > MAX_IMAGE_BYTES + 64 * 1024) return back(event, '/', 'Images must be under 10 MB');
  const parts = (await readMultipartFormData(event)) ?? [];
  const field = (name: string) => parts.find((p) => p.name === name && !p.filename)?.data.toString('utf8').trim();
  const title = field('title');
  const body = field('body');
  if (!title || !body) return back(event, '/', 'Title and body are required');
  const file = parts.find((p) => p.name === 'image' && p.filename !== undefined);
  const bytes = file?.data.length ? file.data : null;
  if (bytes && bytes.length > MAX_IMAGE_BYTES) return back(event, '/', 'Images must be under 10 MB');
  const mime = bytes && sniffImage(bytes);
  if (bytes && !mime) return back(event, '/', 'Images must be PNG, JPEG, GIF or WebP');

  const ts = await useTrustSafety();
  const post = { id: newId('p'), authorId: user.id, title, body };
  const ref = ts.ref('post', post.id);
  // Every new, edited or deleted post, comment and user is queued for Coop (syncToCoop) in the
  // same transaction as the write, so Coop's rules see it and moderators see the latest version.
  if (!bytes || !mime) {
    await prisma.$transaction(async (tx) => {
      await tx.post.create({ data: { ...post, status: 'published' } });
      await syncToCoop(ts, tx, ref);
    });
    return back(event, `/posts/${post.id}`, POST_CREATED.published);
  }
  const imageFile = `${post.id}.${extOf(mime)}`;
  media.write(imageFile, bytes);
  // Unpublished until the upload gate has looked at it; the gate needs the post to load.
  await prisma.post.create({ data: { ...post, imageFile, imageMime: mime, status: 'held' } });
  // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
  // author notified) by the library.
  const gate = await ts.media.check({ bytes, ref, filename: imageFile });
  const status = GATE_STATUS[gate.verdict as keyof typeof GATE_STATUS] as Status;
  // Blocked posts go to Coop too: its rules add the strike and keep the record.
  const { matches: _matches, ...result } = gate;
  await prisma.$transaction(async (tx) => {
    await tx.post.update({ where: { id: post.id }, data: { status, gate: JSON.parse(JSON.stringify(result)) } });
    await syncToCoop(ts, tx, ref);
  });
  return back(event, `/posts/${post.id}`, POST_CREATED[status]);
});
