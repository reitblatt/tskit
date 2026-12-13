import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { serve } from '@hono/node-server';
import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, now, POST_CREATED, requireSecret, sniffImage, validSignup } from '@tskit-examples/shared/app';
import { debugItem } from '@tskit-examples/shared/debug';
import { framework } from '@tskit-examples/shared/frameworks';
import { createFetchHandler } from '@tskit/core';
import { createMediaSigner } from '@tskit/media';
import { createUiServer } from '@tskit/ui/serve';
import { and, asc, desc, eq, getTableColumns, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';

import { openDb } from './db.js';
import { comments, posts, users } from './schema.js';
import { makeTrustSafety, syncToCoop } from './trust-safety.js';
import * as V from './views.js';

const PORT = Number(process.env.PORT ?? framework('hono').port);
const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const DATA_DIR = resolve(process.env.DATA_DIR ?? '.data');
const DATABASE_URL = process.env.DATABASE_URL ?? join(DATA_DIR, 'app.sqlite');
// RUN_WORKER=0: web only, without tskit's poller.
const WORKER = process.env.RUN_WORKER !== '0';
let SESSION_SECRET, MEDIA_URL_SECRET;
try {
  SESSION_SECRET = requireSecret('SESSION_SECRET');
  MEDIA_URL_SECRET = requireSecret('MEDIA_URL_SECRET');
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const { db, storage, close: closeDb } = openDb(resolve(DATABASE_URL));

const mediaDir = join(DATA_DIR, 'media');
mkdirSync(mediaDir, { recursive: true });
const media = {
  write: (file, bytes) => writeFileSync(join(mediaDir, file), bytes),
  read: (file) => readFileSync(join(mediaDir, file)),
  delete: (file) => rmSync(join(mediaDir, file), { force: true }),
};
// HMA runs in Docker and fetches these too, so the base URL must be reachable from its container
// (and from moderators' browsers), not `localhost`.
const signer = createMediaSigner({ secret: MEDIA_URL_SECRET, baseUrl: process.env.MEDIA_BASE_URL ?? APP_URL });

let ts;
try {
  ts = makeTrustSafety({ db, storage, appUrl: APP_URL, signer, media, worker: WORKER });
} catch (e) {
  console.error(`${e.message}\nRun \`pnpm provision\` first (see README).`);
  process.exit(1);
}
// The tskit tables: an app with its own migration tool applies `tskit migrations sql` instead.
await ts.storage.migrate();
await ts.ready();
const userRef = (id) => ts.ref('user', id);
const postRef = (id) => ts.ref('post', id);

// ------------------------------------------------------------------ sessions: the user id in a signed cookie
const COOKIE = { path: '/', httpOnly: true, sameSite: 'Lax', secure: APP_URL.startsWith('https:') };
async function sessionUser(c) {
  const id = await getSignedCookie(c, SESSION_SECRET, 'sid');
  return id ? db.select().from(users).where(eq(users.id, id)).get() : undefined;
}
const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
const checkPassword = (pw, stored) => {
  const a = Buffer.from(hashPassword(pw, stored.split(':')[0]));
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
};

const app = new Hono();
// tskit's webhook, JSON API and UI bundle take Hono's Web `Request` as it is, before anything reads
// its body: the webhook needs the raw bytes. `basePath` is matched against the request's full URL
// path, not one relative to where this app is mounted, so the route and both handlers share
// TSKIT_BASE. The pages' `uiScript()` (views.js) uses the default `/tskit` too, and so does the
// webhook URL from the shared examples/shared/tskit-config.js: override `webhookUrl` in
// tskit.config.js and run `tskit sync` to tell Coop.
const TSKIT_BASE = '/tskit';
const tskit = createFetchHandler(ts, { basePath: TSKIT_BASE, getUser: (_request, c) => sessionUser(c) });
const tskitUi = createUiServer({ basePath: TSKIT_BASE });
app.use(`${TSKIT_BASE}/*`, async (c, next) => (await tskit(c.req.raw, c)) ?? tskitUi(c.req.raw) ?? next());

// Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire.
app.get('/media/:file', async (c) => {
  const id = signer.verifyRequest(c.req.param('file'), c.req.query());
  if (!id) return c.body(null, 403);
  const p = await db.select().from(posts).where(eq(posts.id, id)).get();
  if (!p?.imageFile) return c.body(null, 404);
  return c.body(media.read(p.imageFile), 200, { 'content-type': p.imageMime, 'cache-control': 'private, no-store' });
});

app.get('/healthz', (c) => c.json({ ok: true }));

// The signed-in user, and `c.render(body, { title })` for pages in the layout.
app.use(async (c, next) => {
  const user = await sessionUser(c);
  c.set('user', user);
  c.setRenderer(async (body, { title }) => {
    const me = user ? await ts.me(userRef(user.id)) : null;
    return c.html(V.layout({ title, user, me, flash: c.req.query('flash'), body }));
  });
  await next();
});

const requireUser = createMiddleware(async (c, next) => (c.get('user') ? next() : c.redirect('/login')));
const requireActive = createMiddleware(async (c, next) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (await ts.isActive(userRef(user.id))) return next();
  c.status(403);
  return c.render(V.suspended(), { title: 'Suspended' });
});
const isActive = async (user) => Boolean(user && (await ts.isActive(userRef(user.id))));
const back = (c, path, flash) => c.redirect(`${path}${flash ? `${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : ''}`);
const notFound = (c, body = V.notFound()) => {
  c.status(404);
  return c.render(body, { title: 'Not found' });
};
const form = async (c) => {
  const b = await c.req.parseBody();
  return (name) => (typeof b[name] === 'string' ? b[name] : undefined);
};
// For the routes that read a form: bodyLimit counts the bytes as they arrive, chunked ones too.
const formLimit = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.text('Payload too large', 413) });

app.get('/signup', (c) => c.render(V.authForm({ mode: 'signup' }), { title: 'Sign up' }));
app.post('/signup', formLimit, async (c) => {
  const f = await form(c);
  const [username, password, bio = ''] = [f('username'), f('password'), f('bio')];
  const fail = (error, status) => {
    c.status(status);
    return c.render(V.authForm({ mode: 'signup', error }), { title: 'Sign up' });
  };
  if (!validSignup(username, password)) return fail('Invalid username or password', 400);
  if (await db.select({ id: users.id }).from(users).where(eq(users.username, username)).get()) return fail('Username taken', 409);
  const user = { id: newId('u'), username, passwordHash: hashPassword(password), bio: bio.slice(0, 200), createdAt: now() };
  await db.transaction(async (tx) => {
    await tx.insert(users).values(user);
    await syncToCoop(ts, tx, userRef(user.id));
  });
  await setSignedCookie(c, 'sid', user.id, SESSION_SECRET, COOKIE);
  return c.redirect('/');
});
app.get('/login', (c) => c.render(V.authForm({ mode: 'login' }), { title: 'Log in' }));
app.post('/login', formLimit, async (c) => {
  const f = await form(c);
  const user = await db
    .select()
    .from(users)
    .where(eq(users.username, f('username') ?? ''))
    .get();
  if (!user || !checkPassword(f('password') ?? '', user.passwordHash)) {
    c.status(401);
    return c.render(V.authForm({ mode: 'login', error: 'Wrong username or password' }), { title: 'Log in' });
  }
  await setSignedCookie(c, 'sid', user.id, SESSION_SECRET, COOKIE);
  return c.redirect('/');
});
app.post('/logout', (c) => {
  deleteCookie(c, 'sid', COOKIE);
  return c.redirect('/');
});

const postsWithAuthor = () =>
  db
    .select({ ...getTableColumns(posts), username: users.username })
    .from(posts)
    .innerJoin(users, eq(users.id, posts.authorId));
const getPost = (id) => postsWithAuthor().where(eq(posts.id, id)).get();
/** Readers see published posts and placeholders for removed and deleted ones; authors also see their held and blocked posts. */
const visible = (post, user) => Boolean(post) && (post.authorId === user?.id || !['held', 'blocked'].includes(post.status));
/** The post page's <title>: placeholders don't show the title either. */
const pageTitle = (post, user) =>
  post.status === 'deleted' ? 'Post deleted' : post.status === 'removed' && post.authorId !== user?.id ? 'Post removed' : post.title;

app.get('/', async (c) => {
  const user = c.get('user');
  const feed = await postsWithAuthor().where(eq(posts.status, 'published')).orderBy(desc(posts.createdAt)).limit(50);
  return c.render(V.home({ user, active: await isActive(user), posts: feed }), { title: 'Home' });
});

// Every new, edited or deleted post, comment and user is queued for Coop (syncToCoop) in the same
// transaction as the write, so Coop's rules see it and moderators see the latest version.
const uploadLimit = bodyLimit({ maxSize: MAX_IMAGE_BYTES + 64 * 1024, onError: (c) => back(c, '/', 'Images must be under 10 MB') });
app.post('/posts', requireActive, uploadLimit, async (c) => {
  const b = await c.req.parseBody();
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const body = typeof b.body === 'string' ? b.body.trim() : '';
  if (!title || !body) return back(c, '/', 'Title and body are required');
  const upload = b.image instanceof File && b.image.size ? b.image : null;
  if (upload && upload.size > MAX_IMAGE_BYTES) return back(c, '/', 'Images must be under 10 MB');
  const bytes = upload && Buffer.from(await upload.arrayBuffer());
  const mime = bytes && sniffImage(bytes);
  if (bytes && !mime) return back(c, '/', 'Images must be PNG, JPEG, GIF or WebP');
  const post = { id: newId('p'), authorId: c.get('user').id, title, body, createdAt: now() };

  if (!bytes) {
    await db.transaction(async (tx) => {
      await tx.insert(posts).values({ ...post, status: 'published' });
      await syncToCoop(ts, tx, postRef(post.id));
    });
    return back(c, `/posts/${post.id}`, POST_CREATED.published);
  }
  const file = `${post.id}.${extOf(mime)}`;
  media.write(file, bytes);
  // Unpublished until the upload gate has looked at it; the gate needs the post to load.
  await db.insert(posts).values({ ...post, imageFile: file, imageMime: mime, status: 'held' });
  // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
  // author notified) by the library.
  const gate = await ts.media.check({ bytes, ref: postRef(post.id), filename: file });
  const status = GATE_STATUS[gate.verdict];
  // Blocked posts go to Coop too: its rules add the strike and keep the record.
  await db.transaction(async (tx) => {
    await tx
      .update(posts)
      .set({ status, gate: { ...gate, matches: undefined } })
      .where(eq(posts.id, post.id));
    await syncToCoop(ts, tx, postRef(post.id));
  });
  return back(c, `/posts/${post.id}`, POST_CREATED[status]);
});

app.get('/posts/:id', async (c) => {
  const user = c.get('user');
  const post = await getPost(c.req.param('id'));
  if (!visible(post, user)) return notFound(c, V.notAvailable());
  const thread = await db
    .select({ ...getTableColumns(comments), username: users.username })
    .from(comments)
    .innerJoin(users, eq(users.id, comments.authorId))
    .where(eq(comments.postId, post.id))
    .orderBy(asc(comments.createdAt));
  return c.render(V.postPage({ user, active: await isActive(user), post, comments: thread }), { title: pageTitle(post, user) });
});

app.get('/posts/:id/image', async (c) => {
  const user = c.get('user');
  const post = await getPost(c.req.param('id'));
  const canSee = post?.imageFile && (post.status === 'published' || (post.authorId === user?.id && post.status !== 'deleted'));
  if (!canSee) return c.body(null, 404);
  return c.body(media.read(post.imageFile), 200, { 'content-type': post.imageMime, 'cache-control': 'private, no-store' });
});

// Only published posts can be edited: an author could otherwise swap in worse content after review.
const editable = (post, user) => post && post.authorId === user.id && post.status === 'published';
app.get('/posts/:id/edit', requireActive, async (c) => {
  const post = await getPost(c.req.param('id'));
  if (!editable(post, c.get('user'))) return notFound(c);
  return c.render(V.editPostForm({ post }), { title: 'Edit' });
});
app.post('/posts/:id/edit', requireActive, formLimit, async (c) => {
  const post = await getPost(c.req.param('id'));
  if (!editable(post, c.get('user'))) return notFound(c);
  const f = await form(c);
  const title = f('title')?.trim();
  const body = f('body')?.trim();
  if (!title || !body) return back(c, `/posts/${post.id}/edit`, 'Title and body are required');
  await db.transaction(async (tx) => {
    await tx
      .update(posts)
      .set({ title, body, editedAt: now() })
      .where(and(eq(posts.id, post.id), eq(posts.status, 'published')));
    await syncToCoop(ts, tx, postRef(post.id));
  });
  return c.redirect(`/posts/${post.id}`);
});
app.post('/posts/:id/delete', requireUser, async (c) => {
  const post = await getPost(c.req.param('id'));
  if (!post || post.authorId !== c.get('user').id) return notFound(c);
  if (post.status !== 'deleted') {
    await db.transaction(async (tx) => {
      await tx.update(posts).set({ status: 'deleted', imageFile: null }).where(eq(posts.id, post.id));
      await syncToCoop(ts, tx, postRef(post.id));
    });
    if (post.imageFile) media.delete(post.imageFile);
  }
  return back(c, '/me', 'Post deleted');
});

app.post('/posts/:id/comments', requireActive, formLimit, async (c) => {
  const post = await getPost(c.req.param('id'));
  if (!post || post.status !== 'published') return notFound(c);
  const body = (await form(c))('body')?.trim();
  if (!body) return back(c, `/posts/${post.id}`, 'Comment is empty');
  const comment = { id: newId('c'), postId: post.id, authorId: c.get('user').id, body, status: 'published', createdAt: now() };
  await db.transaction(async (tx) => {
    await tx.insert(comments).values(comment);
    await syncToCoop(ts, tx, ts.ref('comment', comment.id));
  });
  return c.redirect(`/posts/${post.id}#${comment.id}`);
});
app.post('/comments/:id/delete', requireUser, async (c) => {
  const comment = await db.select().from(comments).where(eq(comments.id, c.req.param('id'))).get();
  if (!comment || comment.authorId !== c.get('user').id) return notFound(c);
  await db.transaction(async (tx) => {
    await tx
      .update(comments)
      .set({ status: 'deleted' })
      .where(and(eq(comments.id, comment.id), ne(comments.status, 'deleted')));
    await syncToCoop(ts, tx, ts.ref('comment', comment.id));
  });
  return back(c, `/posts/${comment.postId}`, 'Comment deleted');
});

app.get('/users/:username', async (c) => {
  const profileUser = await db.select().from(users).where(eq(users.username, c.req.param('username'))).get();
  if (!profileUser) return notFound(c, V.notFound('No such user.'));
  const own = await postsWithAuthor()
    .where(and(eq(posts.authorId, profileUser.id), eq(posts.status, 'published')))
    .orderBy(desc(posts.createdAt));
  return c.render(V.profile({ user: c.get('user'), profileUser, posts: own }), { title: `@${profileUser.username}` });
});

app.get('/me', requireUser, async (c) => {
  const own = await db
    .select()
    .from(posts)
    .where(and(eq(posts.authorId, c.get('user').id), ne(posts.status, 'deleted')))
    .orderBy(desc(posts.createdAt));
  // The decision on each post its author can appeal, or has appealed.
  const decisions = new Map();
  for (const p of own) decisions.set(p.id, (await ts.status(postRef(p.id))).enforcements.find((e) => e.canAppeal || e.appeal));
  return c.render(V.myPosts({ posts: own, decisions }), { title: 'My posts' });
});

// Reports, notifications and appeals are @tskit/ui elements talking to /tskit/api.
app.get('/reports', requireUser, (c) => c.render(V.myReports(), { title: 'My reports' }));
app.get('/notifications', requireUser, (c) => c.render(V.notificationsPage(), { title: 'Notifications' }));
app.get('/account', requireUser, (c) => c.render(V.accountPage(), { title: 'Account' }));

// Introspection for the E2E suite (async Coop round trips). Off by default.
if (process.env.ENABLE_DEBUG_ROUTES === '1') {
  const rows = {
    post: async (id) => {
      const p = await db.select().from(posts).where(eq(posts.id, id)).get();
      return p && { status: p.status, owner: p.authorId, gate: p.gate };
    },
    comment: async (id) => {
      const cm = await db.select().from(comments).where(eq(comments.id, id)).get();
      return cm && { status: cm.status, owner: cm.authorId };
    },
    user: async (id) => {
      const u = await db.select().from(users).where(eq(users.id, id)).get();
      return u && { status: u.suspendedAt ? 'suspended' : 'active', owner: u.id };
    },
  };
  app.get('/_debug/items/:entity/:id', async (c) => {
    const { entity, id } = c.req.param();
    const row = Object.hasOwn(rows, entity) ? await rows[entity](id) : undefined;
    if (!row) return c.json({ error: 'Not found' }, 404);
    return c.json(await debugItem(ts, ts.ref(entity, id), row));
  });
}

app.notFound((c) => notFound(c));
app.onError((e, c) => {
  if (e instanceof HTTPException) return e.getResponse();
  console.error(e);
  return c.text('Internal error', 500);
});

// All interfaces: HMA's Docker container fetches media from the host's bridge address.
const server = serve({ fetch: app.fetch, port: PORT, hostname: '0.0.0.0' }, () =>
  console.log(`Listening on ${APP_URL} (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId}${WORKER ? '' : ', web only'})`),
);

// Stop taking requests and let in-flight ones finish, then in-flight sends to Coop (claims of sends
// cut short expire on their own), then the database.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    new Promise((done) => server.close(done))
      .then(() => ts.close())
      .then(closeDb)
      .finally(() => process.exit(0));
  });
}
