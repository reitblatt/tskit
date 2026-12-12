// POST /posts: a new post, multipart with an optional image that goes through the upload gate.
import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, now, POST_CREATED, sniffImage } from '@tskit-examples/shared/app';
import { eq } from 'drizzle-orm';

import { posts } from '../../database/schema';
import { back, field, readBody, requireActive, services } from '../.server/http';
import { syncToCoop } from '../.server/trust-safety';
import type { Route } from './+types/posts';

const TOO_LARGE = 'Images must be under 10 MB';

export async function action({ request, context }: Route.ActionArgs) {
  const user = await requireActive(context);
  const { db, ts, media } = services(context);
  // The whole body, bounded, then the platform's multipart parser.
  const raw = await readBody(request, MAX_IMAGE_BYTES + 64 * 1024);
  if (!raw) return back('/', TOO_LARGE);
  const form = await new Response(raw, { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData().catch(() => null);
  if (!form) return back('/', 'Upload failed');
  const title = field(form, 'title');
  const body = field(form, 'body');
  if (!title || !body) return back('/', 'Title and body are required');
  const image = form.get('image');
  const bytes = image instanceof File && image.size ? Buffer.from(await image.arrayBuffer()) : null;
  if (bytes && bytes.length > MAX_IMAGE_BYTES) return back('/', TOO_LARGE);
  const mime = bytes && sniffImage(bytes);
  if (bytes && !mime) return back('/', 'Images must be PNG, JPEG, GIF or WebP');
  const post = { id: newId('p'), authorId: user.id, title, body, createdAt: now() };
  const ref = ts.ref('post', post.id);

  // Every new, edited or deleted post, comment and user is queued for Coop (syncToCoop) in the
  // same transaction as the write, so Coop's rules see it and moderators see the latest version.
  if (!bytes) {
    await db.transaction(async (tx) => {
      await tx.insert(posts).values({ ...post, status: 'published' });
      await syncToCoop(ts, tx, ref);
    });
    return back(`/posts/${post.id}`, POST_CREATED.published);
  }
  const file = `${post.id}.${extOf(mime)}`;
  media.write(file, bytes);
  // Unpublished until the upload gate has looked at it; the gate needs the post to load.
  await db.insert(posts).values({ ...post, imageFile: file, imageMime: mime, status: 'held' });
  // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
  // author notified) by the library.
  const gate = await ts.media!.check({ bytes, ref, filename: file });
  const status = GATE_STATUS[gate.verdict] as 'published' | 'held' | 'blocked';
  // Blocked posts go to Coop too: its rules add the strike and keep the record.
  await db.transaction(async (tx) => {
    await tx
      .update(posts)
      .set({ status, gate: { ...gate, matches: undefined } })
      .where(eq(posts.id, post.id));
    await syncToCoop(ts, tx, ref);
  });
  return back(`/posts/${post.id}`, POST_CREATED[status]);
}
