// A new post: multipart `title`, `body` and an optional `image`, which goes through the upload gate.
import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, POST_CREATED, sniffImage } from '@tskit-examples/shared/app';

type Status = keyof typeof POST_CREATED;

export default defineEventHandler(async (event) => {
  const user = await currentUser(event);
  if (!user) return sendRedirect(event, '/login', 302);
  await requireActive(event, user);
  let form: FormData;
  try {
    // The image, plus a little room for the other fields and the multipart framing.
    form = await readLimitedForm(event, MAX_IMAGE_BYTES + 64 * 1024);
  } catch (error) {
    if (isError(error) && error.statusCode === 413) return back(event, '/', 'Images must be under 10 MB');
    throw error;
  }
  const title = formText(form, 'title')?.trim();
  const body = formText(form, 'body')?.trim();
  if (!title || !body) return back(event, '/', 'Title and body are required');
  const file = form.get('image');
  const bytes = file instanceof File && file.size > 0 ? Buffer.from(await file.arrayBuffer()) : null;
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
