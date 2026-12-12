import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, now, POST_CREATED, requireSecret, sniffImage, validSignup } from '@tskit-examples/shared/app';
import { debugItem } from '@tskit-examples/shared/debug';
import { databaseUrl, framework } from '@tskit-examples/shared/frameworks';
import { requireActive, tskitRouter } from '@tskit/express';
import { createMediaSigner } from '@tskit/media';
import express from 'express';
import multer from 'multer';

import { createTables, ensureDatabase, openDb } from './db.js';
import { makeTrustSafety, startQueue, syncToCoop, workSyncQueue } from './trust-safety.js';
import * as V from './views.js';

const PORT = Number(process.env.PORT ?? framework('express').port);
const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL ?? databaseUrl('express');
const DATA_DIR = resolve(process.env.DATA_DIR ?? '.data');
// RUN_WORKER=0: a web-only process; another process runs the sync worker and tskit's poller.
const WORKER = process.env.RUN_WORKER !== '0';
let SESSION_SECRET, MEDIA_URL_SECRET;
try {
  SESSION_SECRET = requireSecret('SESSION_SECRET');
  MEDIA_URL_SECRET = requireSecret('MEDIA_URL_SECRET');
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

await ensureDatabase(DATABASE_URL);
const db = openDb(DATABASE_URL);
await createTables(db);
const boss = await startQueue(DATABASE_URL);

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
  ts = makeTrustSafety({ db, appUrl: APP_URL, boss, signer, media, worker: WORKER });
} catch (e) {
  console.error(`${e.message}\nRun \`pnpm provision\` first (see README).`);
  process.exit(1);
}
// The tskit tables: an app with its own migration tool applies `tskit migrations sql` instead.
await ts.storage.migrate();
await ts.ready();
if (WORKER) await workSyncQueue(boss, ts);
const userRef = (id) => ts.ref('user', id);
const postRef = (id) => ts.ref('post', id);

// ------------------------------------------------------------------ sessions: a signed user id and expiry in a cookie
// Stateless, so logout can't revoke a copied cookie: the expiry bounds how long one stays valid.
const SESSION_MAX_AGE = 7 * 24 * 60 * 60;
const SECURE = APP_URL.startsWith('https:') ? '; Secure' : '';
const sign = (v) => `${v}.${createHmac('sha256', SESSION_SECRET).update(v).digest('base64url')}`;
const safeEqual = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
async function sessionUser(req) {
  const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith('sid='))?.slice(4);
  if (!raw) return undefined;
  const v = decodeURIComponent(raw);
  const payload = v.slice(0, v.lastIndexOf('.'));
  if (!safeEqual(sign(payload), v)) return undefined;
  const [id, expires] = payload.split('.');
  if (!(Number(expires) > Date.now() / 1000)) return undefined;
  return db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
}
const startSession = (res, userId) => {
  const value = sign(`${userId}.${Math.floor(Date.now() / 1000) + SESSION_MAX_AGE}`);
  return res.set('set-cookie', `sid=${encodeURIComponent(value)}; Path=/; Max-Age=${SESSION_MAX_AGE}; HttpOnly; SameSite=Lax${SECURE}`);
};
const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
const checkPassword = (pw, stored) => safeEqual(hashPassword(pw, stored.split(':')[0]), stored);

const app = express();
app.disable('x-powered-by');
// Coop's webhooks need the raw body, so the router goes before any body parser.
app.use(tskitRouter(ts, { getUser: sessionUser }));

// Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire.
app.get('/media/:file', async (req, res) => {
  const id = signer.verifyRequest(req.params.file, req.query);
  if (!id) return res.status(403).end();
  const p = await db.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirst();
  if (!p?.image_file) return res.status(404).end();
  res.type(p.image_mime).set('cache-control', 'private, no-store').send(media.read(p.image_file));
});

app.use(express.urlencoded({ extended: false }));
app.use(async (req, res, next) => {
  try {
    req.user = await sessionUser(req);
    // One read of the account per request, so the page's banner and its controls agree.
    let me;
    req.me = () => (me ??= req.user ? ts.me(userRef(req.user.id)) : Promise.resolve(null));
    res.page = async (title, body, status = 200) => {
      const me = await req.me();
      res.status(status).type('html').send(V.layout({ title, user: req.user, me, flash: req.query.flash, body }));
    };
    next();
  } catch (e) {
    next(e);
  }
});

/** A form field's text; repeated fields (arrays) and missing ones are undefined. */
const field = (req, name) => (typeof req.body?.[name] === 'string' ? req.body[name] : undefined);
const requireUser = (req, res, next) => (req.user ? next() : res.redirect('/login'));
const activeUser = [
  requireUser,
  requireActive(ts, { getUser: (req) => req.user, onBlocked: (req, res) => res.page('Suspended', '<p>Your account is suspended.</p>', 403) }),
];
const isActive = async (req) => Boolean((await req.me())?.active);
const back = (res, path, flash) => res.redirect(`${path}${flash ? `${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : ''}`);
const notFound = (res, body = '<p>Not found.</p>') => res.page('Not found', body, 404);

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/signup', (req, res) => res.page('Sign up', V.authForm({ mode: 'signup' })));
app.post('/signup', async (req, res) => {
  const [username, password, bio = ''] = ['username', 'password', 'bio'].map((n) => field(req, n));
  if (!validSignup(username, password)) return res.page('Sign up', V.authForm({ mode: 'signup', error: 'Invalid username or password' }), 400);
  if (await db.selectFrom('users').select('id').where('username', '=', username).executeTakeFirst()) {
    return res.page('Sign up', V.authForm({ mode: 'signup', error: 'Username taken' }), 409);
  }
  const user = { id: newId('u'), username, password_hash: hashPassword(password), bio: bio.slice(0, 200), created_at: now() };
  await db.transaction().execute(async (tx) => {
    await tx.insertInto('users').values(user).execute();
    await syncToCoop(boss, tx, userRef(user.id));
  });
  startSession(res, user.id).redirect('/');
});
app.get('/login', (req, res) => res.page('Log in', V.authForm({ mode: 'login' })));
app.post('/login', async (req, res) => {
  const user = await db.selectFrom('users').selectAll().where('username', '=', field(req, 'username') ?? '').executeTakeFirst();
  if (!user || !checkPassword(field(req, 'password') ?? '', user.password_hash)) {
    return res.page('Log in', V.authForm({ mode: 'login', error: 'Wrong username or password' }), 401);
  }
  startSession(res, user.id).redirect('/');
});
app.post('/logout', (req, res) => res.set('set-cookie', `sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${SECURE}`).redirect('/'));

const postsWithAuthor = () => db.selectFrom('posts').innerJoin('users', 'users.id', 'posts.author_id').selectAll('posts').select('users.username');
const getPost = (id) => postsWithAuthor().where('posts.id', '=', id).executeTakeFirst();
/** Readers see published posts and placeholders for removed and deleted ones; authors also see their held and blocked posts. */
const visible = (post, user) => Boolean(post) && (post.author_id === user?.id || !['held', 'blocked'].includes(post.status));
/** The page title: placeholders (deleted, or removed for anyone but the author) don't reveal the post's title. */
const postTitle = (post, user) =>
  post.status === 'deleted' ? 'Post deleted' : post.status === 'removed' && post.author_id !== user?.id ? 'Post removed' : post.title;

app.get('/', async (req, res) => {
  const posts = await postsWithAuthor().where('posts.status', '=', 'published').orderBy('posts.created_at', 'desc').limit(50).execute();
  await res.page('Home', V.home({ user: req.user, active: await isActive(req), posts }));
});

// Every new, edited or deleted post, comment and user is queued for Coop (syncToCoop) in the same
// transaction as the write, so Coop's rules see it and moderators see the latest version.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } });
app.post('/posts', activeUser, upload.single('image'), async (req, res) => {
  const title = field(req, 'title')?.trim();
  const body = field(req, 'body')?.trim();
  if (!title || !body) return back(res, '/', 'Title and body are required');
  const bytes = req.file?.size ? req.file.buffer : null;
  const mime = bytes && sniffImage(bytes);
  if (bytes && !mime) return back(res, '/', 'Images must be PNG, JPEG, GIF or WebP');
  const post = { id: newId('p'), author_id: req.user.id, title, body, created_at: now() };

  if (!bytes) {
    await db.transaction().execute(async (tx) => {
      await tx.insertInto('posts').values({ ...post, status: 'published' }).execute();
      await syncToCoop(boss, tx, postRef(post.id));
    });
    return back(res, `/posts/${post.id}`, POST_CREATED.published);
  }
  const file = `${post.id}.${extOf(mime)}`;
  media.write(file, bytes);
  // Unpublished until the upload gate has looked at it; the gate needs the post to load.
  await db.insertInto('posts').values({ ...post, image_file: file, image_mime: mime, status: 'held' }).execute();
  // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
  // author notified) by the library.
  const gate = await ts.media.check({ bytes, ref: postRef(post.id), filename: file });
  const status = GATE_STATUS[gate.verdict];
  // Blocked posts go to Coop too: its rules add the strike and keep the record.
  await db.transaction().execute(async (tx) => {
    await tx.updateTable('posts').set({ status, gate: JSON.stringify({ ...gate, matches: undefined }) }).where('id', '=', post.id).execute();
    await syncToCoop(boss, tx, postRef(post.id));
  });
  back(res, `/posts/${post.id}`, POST_CREATED[status]);
});

app.get('/posts/:id', async (req, res) => {
  const post = await getPost(req.params.id);
  if (!visible(post, req.user)) return notFound(res, V.notAvailable());
  const comments = await db
    .selectFrom('comments')
    .innerJoin('users', 'users.id', 'comments.author_id')
    .selectAll('comments')
    .select('users.username')
    .where('post_id', '=', post.id)
    .orderBy('comments.created_at')
    .execute();
  await res.page(postTitle(post, req.user), V.postPage({ user: req.user, active: await isActive(req), post, comments }));
});

app.get('/posts/:id/image', async (req, res) => {
  const post = await getPost(req.params.id);
  const canSee = post?.image_file && (post.status === 'published' || (post.author_id === req.user?.id && post.status !== 'deleted'));
  if (!canSee) return res.status(404).end();
  res.type(post.image_mime).set('cache-control', 'private, no-store').send(media.read(post.image_file));
});

// Only published posts can be edited: an author could otherwise swap in worse content after review.
const editable = (post, user) => post && post.author_id === user.id && post.status === 'published';
app.get('/posts/:id/edit', activeUser, async (req, res) => {
  const post = await getPost(req.params.id);
  if (!editable(post, req.user)) return notFound(res);
  await res.page('Edit', V.editPostForm({ post }));
});
app.post('/posts/:id/edit', activeUser, async (req, res) => {
  const post = await getPost(req.params.id);
  const title = field(req, 'title')?.trim();
  const body = field(req, 'body')?.trim();
  if (!editable(post, req.user)) return notFound(res);
  if (!title || !body) return back(res, `/posts/${post.id}/edit`, 'Title and body are required');
  await db.transaction().execute(async (tx) => {
    await tx.updateTable('posts').set({ title, body, edited_at: now() }).where('id', '=', post.id).where('status', '=', 'published').execute();
    await syncToCoop(boss, tx, postRef(post.id));
  });
  res.redirect(`/posts/${post.id}`);
});
app.post('/posts/:id/delete', requireUser, async (req, res) => {
  const post = await getPost(req.params.id);
  if (!post || post.author_id !== req.user.id) return notFound(res);
  if (post.status !== 'deleted') {
    await db.transaction().execute(async (tx) => {
      await tx.updateTable('posts').set({ status: 'deleted', image_file: null }).where('id', '=', post.id).execute();
      await syncToCoop(boss, tx, postRef(post.id));
    });
    if (post.image_file) media.delete(post.image_file);
  }
  back(res, '/me', 'Post deleted');
});

app.post('/posts/:id/comments', activeUser, async (req, res) => {
  const post = await getPost(req.params.id);
  if (!post || post.status !== 'published') return notFound(res);
  const body = field(req, 'body')?.trim();
  if (!body) return back(res, `/posts/${post.id}`, 'Comment is empty');
  const c = { id: newId('c'), post_id: post.id, author_id: req.user.id, body, status: 'published', created_at: now() };
  await db.transaction().execute(async (tx) => {
    await tx.insertInto('comments').values(c).execute();
    await syncToCoop(boss, tx, ts.ref('comment', c.id));
  });
  res.redirect(`/posts/${post.id}#${c.id}`);
});
app.post('/comments/:id/delete', requireUser, async (req, res) => {
  const c = await db.selectFrom('comments').selectAll().where('id', '=', req.params.id).executeTakeFirst();
  if (!c || c.author_id !== req.user.id) return notFound(res);
  await db.transaction().execute(async (tx) => {
    await tx.updateTable('comments').set({ status: 'deleted' }).where('id', '=', c.id).where('status', '!=', 'deleted').execute();
    await syncToCoop(boss, tx, ts.ref('comment', c.id));
  });
  back(res, `/posts/${c.post_id}`, 'Comment deleted');
});

app.get('/users/:username', async (req, res) => {
  const profileUser = await db.selectFrom('users').selectAll().where('username', '=', req.params.username).executeTakeFirst();
  if (!profileUser) return notFound(res, '<p>No such user.</p>');
  const posts = await postsWithAuthor().where('author_id', '=', profileUser.id).where('posts.status', '=', 'published').orderBy('posts.created_at', 'desc').execute();
  await res.page(`@${profileUser.username}`, V.profile({ user: req.user, profileUser, posts }));
});

app.get('/me', requireUser, async (req, res) => {
  const posts = await db.selectFrom('posts').selectAll().where('author_id', '=', req.user.id).where('status', '!=', 'deleted').orderBy('created_at', 'desc').execute();
  // The decision on each post its author can appeal, or has appealed.
  const decisions = new Map();
  for (const p of posts) decisions.set(p.id, (await ts.status(postRef(p.id))).enforcements.find((e) => e.canAppeal || e.appeal));
  await res.page('My posts', V.myPosts({ posts, decisions }));
});

// Reports, notifications and appeals are @tskit/ui elements talking to /tskit/api.
app.get('/reports', requireUser, (req, res) => res.page('My reports', V.myReports()));
app.get('/notifications', requireUser, (req, res) => res.page('Notifications', V.notificationsPage()));
app.get('/account', requireUser, (req, res) => res.page('Account', V.accountPage()));

// Introspection for the E2E suite (async Coop round trips). Off by default.
if (process.env.ENABLE_DEBUG_ROUTES === '1') {
  const rows = {
    post: async (id) => {
      const p = await db.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirst();
      return p && { status: p.status, owner: p.author_id, gate: p.gate };
    },
    comment: async (id) => {
      const c = await db.selectFrom('comments').selectAll().where('id', '=', id).executeTakeFirst();
      return c && { status: c.status, owner: c.author_id };
    },
    user: async (id) => {
      const u = await db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
      return u && { status: u.suspended_at ? 'suspended' : 'active', owner: u.id };
    },
  };
  app.get('/_debug/items/:entity/:id', async (req, res) => {
    const row = Object.hasOwn(rows, req.params.entity) ? await rows[req.params.entity](req.params.id) : undefined;
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(await debugItem(ts, ts.ref(req.params.entity, req.params.id), row));
  });
}

app.use((err, req, res, _next) => {
  if (err instanceof multer.MulterError) return back(res, '/', err.code === 'LIMIT_FILE_SIZE' ? 'Images must be under 10 MB' : 'Upload failed');
  console.error(err);
  res.status(500).send('Internal error');
});

// All interfaces: HMA's Docker container fetches media from the host's bridge address.
const server = app.listen(PORT, '0.0.0.0', () =>
  console.log(`Listening on ${APP_URL} (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId}${WORKER ? '' : ', web only'})`),
);

// Finish in-flight sends to Coop before exiting; claims of sends cut short expire on their own.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close();
    boss
      .stop()
      .then(() => ts.close())
      .finally(() => process.exit(0));
  });
}
