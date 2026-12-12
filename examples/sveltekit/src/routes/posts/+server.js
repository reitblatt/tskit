import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, now, POST_CREATED, sniffImage } from '@tskit-examples/shared/app';
import { eq } from 'drizzle-orm';

import { media, postRef, ts } from '#lib/server/app.js';
import { db } from '#lib/server/db/index.js';
import { posts } from '#lib/server/db/schema.js';
import { back, requireActive } from '#lib/server/guards.js';
import { syncToCoop } from '#lib/server/trust-safety.js';

// Every new, edited or deleted post, comment and user is queued for Coop (syncToCoop) in the same
// transaction as the write, so Coop's rules see it and moderators see the latest version.
export async function POST({ request, locals }) {
  const user = await requireActive(locals);
  // Fails when the body is over adapter-node's BODY_SIZE_LIMIT (start.js).
  const form = await request.formData().catch(() => null);
  if (!form) back('/', 'Images must be under 10 MB');
  const title = String(form.get('title') ?? '').trim();
  const body = String(form.get('body') ?? '').trim();
  if (!title || !body) back('/', 'Title and body are required');
  const file = form.get('image');
  const bytes = file instanceof File && file.size ? Buffer.from(await file.arrayBuffer()) : null;
  if (bytes && bytes.length > MAX_IMAGE_BYTES) back('/', 'Images must be under 10 MB');
  const mime = bytes && sniffImage(bytes);
  if (bytes && !mime) back('/', 'Images must be PNG, JPEG, GIF or WebP');
  const post = { id: newId('p'), authorId: user.id, title, body, createdAt: now() };

  if (!bytes) {
    await db.transaction(async (tx) => {
      await tx.insert(posts).values({ ...post, status: 'published' });
      await syncToCoop(ts, tx, postRef(post.id));
    });
    back(`/posts/${post.id}`, POST_CREATED.published);
  }
  const imageFile = `${post.id}.${extOf(mime)}`;
  media.write(imageFile, bytes);
  // Unpublished until the upload gate has looked at it; the gate needs the post to load.
  await db.insert(posts).values({ ...post, imageFile, imageMime: mime, status: 'held' });
  // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
  // author notified) by the library.
  const gate = await ts.media.check({ bytes, ref: postRef(post.id), filename: imageFile });
  const status = GATE_STATUS[gate.verdict];
  // Blocked posts go to Coop too: its rules add the strike and keep the record.
  await db.transaction(async (tx) => {
    await tx
      .update(posts)
      .set({ status, gate: { ...gate, matches: undefined } })
      .where(eq(posts.id, post.id));
    await syncToCoop(ts, tx, postRef(post.id));
  });
  back(`/posts/${post.id}`, POST_CREATED[status]);
}
