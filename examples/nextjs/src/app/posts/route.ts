import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, POST_CREATED, sniffImage } from '@tskit-examples/shared/app';
import { requireActive } from '@tskit/next';

import { readBody, seeOther } from '@/lib/body';
import { prisma } from '@/lib/db';
import { media } from '@/lib/media';
import { currentUser } from '@/lib/session';
import { postRef, syncToCoop, tskit } from '@/lib/tskit';
import { withFlash } from '@/lib/urls';

const back = (path: string, flash: string) => seeOther(withFlash(path, flash));

/** New posts (multipart, optional image). With an image, the upload gate decides the post's status. */
export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return seeOther('/login');
  // A suspended user gets forbidden(): an empty 403.
  await requireActive(tskit, user);
  const ts = await tskit();
  // The image plus the form's text fields, counted as they arrive: chunked bodies have no content-length.
  const raw = await readBody(req, MAX_IMAGE_BYTES + 64 * 1024);
  if (!raw) return back('/', 'Images must be under 10 MB');
  const form = await new Response(raw, { headers: { 'content-type': req.headers.get('content-type') ?? '' } }).formData();
  const text = (name: string) => {
    const v = form.get(name);
    return typeof v === 'string' ? v.trim() : '';
  };
  const title = text('title');
  const body = text('body');
  if (!title || !body) return back('/', 'Title and body are required');
  const image = form.get('image');
  const bytes = image instanceof File && image.size ? new Uint8Array(await image.arrayBuffer()) : null;
  if (bytes && bytes.byteLength > MAX_IMAGE_BYTES) return back('/', 'Images must be under 10 MB');
  const mime = bytes && sniffImage(bytes);
  if (bytes && !mime) return back('/', 'Images must be PNG, JPEG, GIF or WebP');
  const post = { id: newId('p'), authorId: user.id, title, body };

  if (!bytes) {
    await prisma.$transaction(async (tx) => {
      await tx.post.create({ data: { ...post, status: 'published' } });
      await syncToCoop(tx, postRef(post.id));
    });
    return back(`/posts/${post.id}`, POST_CREATED.published);
  }
  const file = `${post.id}.${extOf(mime)}`;
  media.write(file, bytes);
  // Unpublished until the upload gate has looked at it; the gate needs the post to load.
  await prisma.post.create({ data: { ...post, imageFile: file, imageMime: mime, status: 'held' } });
  // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
  // author notified) by the library.
  const gate = await ts.media.check({ bytes, ref: postRef(post.id), filename: file });
  const status = GATE_STATUS[gate.verdict];
  const { matches: _matches, ...stored } = gate;
  // Blocked posts go to Coop too: its rules add the strike and keep the record.
  await prisma.$transaction(async (tx) => {
    await tx.post.update({ where: { id: post.id }, data: { status, gate: stored } });
    await syncToCoop(tx, postRef(post.id));
  });
  return back(`/posts/${post.id}`, POST_CREATED[status as keyof typeof POST_CREATED]);
}
