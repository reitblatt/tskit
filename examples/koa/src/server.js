import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { STATUS_CODES } from 'node:http';
import { join, resolve } from 'node:path';

import { bodyParser } from '@koa/bodyparser';
import multer from '@koa/multer';
import Router from '@koa/router';
import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, now, POST_CREATED, requireSecret, sniffImage, validSignup } from '@tskit-examples/shared/app';
import { debugItem } from '@tskit-examples/shared/debug';
import { databaseUrl, framework } from '@tskit-examples/shared/frameworks';
import { requireActive, tskitMiddleware } from '@tskit/koa';
import { createMediaSigner } from '@tskit/media';
import Koa from 'koa';
import { MulterError } from 'multer';

import { ensureDatabase, openDb } from './db.js';
import { makeTrustSafety, migrateQueue, startSyncWorker, syncToCoop } from './trust-safety.js';
import * as V from './views.js';

const PORT = Number(process.env.PORT ?? framework('koa').port);
const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL ?? databaseUrl('koa');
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
await db.migrate.latest();
await migrateQueue(DATABASE_URL);

const mediaDir = join(DATA_DIR, 'media');
mkdirSync(mediaDir, { recursive: true });
const media = {
  write: (file, bytes) => writeFileSync(join(mediaDir, file), bytes),
  read: (file) => readFileSync(join(mediaDir, file)),
  delete: (file) => rmSync(join(mediaDir, file), { force: true }),
};
// HMA runs in Docker and fetches these too, so the base URL must be reachable from its container
// (and from moderators' browsers), not `localhost`.
const signer = createMediaSigner({
  secret: MEDIA_URL_SECRET,
  baseUrl: process.env.MEDIA_BASE_URL ?? APP_URL,
});

let ts;
try {
  ts = makeTrustSafety({ db, appUrl: APP_URL, signer, media, worker: WORKER });
} catch (e) {
  console.error(`${e.message}\nRun \`pnpm provision\` first (see README).`);
  process.exit(1);
}
// The tskit tables: an app could instead add `tskit migrations sql` as a Knex migration.
await ts.storage.migrate();
await ts.ready();
const worker = WORKER ? await startSyncWorker(DATABASE_URL, ts) : null;
const userRef = (id) => ts.ref('user', id);
const postRef = (id) => ts.ref('post', id);

const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
const checkPassword = (pw, stored) => {
  const a = Buffer.from(hashPassword(pw, stored.split(':')[0]));
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
};

// Sessions: the user id in a cookie signed with app.keys, Secure when APP_URL is https. Koa refuses
// Secure cookies on a plain-http request, which is what the TLS proxy in front of it sends.
const app = new Koa({ keys: [SESSION_SECRET] });
const SECURE_COOKIES = APP_URL.startsWith('https:');
const setSession = (ctx, userId) => {
  if (SECURE_COOKIES) ctx.cookies.secure = true;
  ctx.cookies.set('sid', userId, {
    signed: true,
    httpOnly: true,
    sameSite: 'lax',
    secure: SECURE_COOKIES,
  });
};
/** A form field's text; repeated (`a=1&a=2`) or nested (`a[b]=1`) fields count as missing. */
const field = (value) => (typeof value === 'string' ? value : undefined);

/** Renders a page in the layout. */
app.context.page = async function (title, body, status = 200) {
  this.status = status;
  this.type = 'html';
  this.body = V.layout({
    title,
    user: this.state.user,
    me: await this.state.account(),
    flash: this.query.flash,
    body,
  });
};
const back = (ctx, path, flash) => ctx.redirect(`${path}${flash ? `${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : ''}`);
const notFound = (ctx, body = '<p>Not found.</p>') => ctx.page('Not found', body, 404);

app.use(async (ctx, next) => {
  try {
    await next();
  } catch (err) {
    if (err instanceof MulterError) {
      const flash = { LIMIT_FILE_SIZE: 'Images must be under 10 MB', LIMIT_FIELD_VALUE: 'Title and body must be under 64 kB' }[err.code];
      return back(ctx, '/', flash ?? 'Upload failed');
    }
    // Client errors: the body parsers' (co-body leaves `expose` unset on invalid JSON) and ctx.throw's.
    if (err.status >= 400 && err.status < 500) {
      ctx.status = err.status;
      ctx.body = err.expose ? err.message : STATUS_CODES[err.status];
      return;
    }
    console.error(err);
    ctx.status = 500;
    ctx.body = 'Internal error';
  }
});

// The session user, and their account state (suspension, unread notices) read at most once per
// request for the page: it renders the banner, the badge and the forms from the same read.
// requireActive, on the routes suspended users can't use, checks suspension with a read of its own.
app.use(async (ctx, next) => {
  const id = ctx.cookies.get('sid', { signed: true });
  ctx.state.user = id ? await db('users').where({ id }).first() : undefined;
  let account;
  ctx.state.account = () => (account ??= ctx.state.user ? ts.me(userRef(ctx.state.user.id)) : Promise.resolve(null));
  await next();
});

// tskit's webhook, JSON API and UI bundle under /tskit. Coop's webhooks need the raw body, so this
// comes before the body parser.
app.use(tskitMiddleware(ts, { getUser: (ctx) => ctx.state.user && { id: ctx.state.user.id } }));

const router = new Router();

// Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire.
router.get('/media/:file', async (ctx) => {
  const id = signer.verifyRequest(ctx.params.file, ctx.query);
  if (!id) return (ctx.status = 403);
  const p = await db('posts').where({ id }).first();
  if (!p?.image_file) return (ctx.status = 404);
  ctx.type = p.image_mime;
  ctx.set('cache-control', 'private, no-store');
  ctx.body = media.read(p.image_file);
});

const requireUser = (ctx, next) => (ctx.state.user ? next() : ctx.redirect('/login'));
const activeUser = [
  requireUser,
  requireActive(ts, {
    getUser: (ctx) => ctx.state.user,
    onBlocked: (ctx) => ctx.page('Suspended', '<p>Your account is suspended.</p>', 403),
  }),
];
const isActive = async (ctx) => Boolean((await ctx.state.account())?.active);

router.get('/healthz', (ctx) => (ctx.body = { ok: true }));

router.get('/signup', (ctx) => ctx.page('Sign up', V.authForm({ mode: 'signup' })));
router.post('/signup', async (ctx) => {
  const username = field(ctx.request.body.username);
  const password = field(ctx.request.body.password);
  const bio = field(ctx.request.body.bio) ?? '';
  if (!validSignup(username, password)) return ctx.page('Sign up', V.authForm({ mode: 'signup', error: 'Invalid username or password' }), 400);
  if (await db('users').where({ username }).first('id')) return ctx.page('Sign up', V.authForm({ mode: 'signup', error: 'Username taken' }), 409);
  const user = {
    id: newId('u'),
    username,
    password_hash: hashPassword(password),
    bio: bio.slice(0, 200),
    created_at: now(),
  };
  await db.transaction(async (trx) => {
    await trx('users').insert(user);
    await syncToCoop(trx, userRef(user.id));
  });
  setSession(ctx, user.id);
  ctx.redirect('/');
});
router.get('/login', (ctx) => ctx.page('Log in', V.authForm({ mode: 'login' })));
router.post('/login', async (ctx) => {
  const user = await db('users')
    .where({ username: field(ctx.request.body.username) ?? '' })
    .first();
  if (!user || !checkPassword(field(ctx.request.body.password) ?? '', user.password_hash)) {
    return ctx.page('Log in', V.authForm({ mode: 'login', error: 'Wrong username or password' }), 401);
  }
  setSession(ctx, user.id);
  ctx.redirect('/');
});
router.post('/logout', (ctx) => {
  setSession(ctx, null);
  ctx.redirect('/');
});

const postsWithAuthor = () => db('posts').join('users', 'users.id', 'posts.author_id').select('posts.*', 'users.username');
const getPost = (id) => postsWithAuthor().where('posts.id', id).first();
/** Readers see published posts and placeholders for removed and deleted ones; authors also see their held and blocked posts. */
const visible = (post, user) => Boolean(post) && (post.author_id === user?.id || !['held', 'blocked'].includes(post.status));
/** The post page's <title>: placeholders don't show the title either. */
const pageTitle = (post, user) =>
  post.status === 'deleted' ? 'Post deleted' : post.status === 'removed' && post.author_id !== user?.id ? 'Post removed' : post.title;

router.get('/', async (ctx) => {
  const posts = await postsWithAuthor().where('posts.status', 'published').orderBy('posts.created_at', 'desc').limit(50);
  await ctx.page('Home', V.home({ user: ctx.state.user, active: await isActive(ctx), posts }));
});

// Every new, edited or deleted post, comment and user is queued for Coop (syncToCoop) in the same
// transaction as the write, so Coop's rules see it and moderators see the latest version.
// Fields: title and body, each up to 64 kB (the form parser's default is 56 kB).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 2, fieldSize: 64 * 1024, parts: 3 },
});
router.post('/posts', ...activeUser, upload.single('image'), async (ctx) => {
  const title = field(ctx.request.body.title)?.trim();
  const body = field(ctx.request.body.body)?.trim();
  if (!title || !body) return back(ctx, '/', 'Title and body are required');
  const bytes = ctx.file?.size ? ctx.file.buffer : null;
  const mime = bytes && sniffImage(bytes);
  if (bytes && !mime) return back(ctx, '/', 'Images must be PNG, JPEG, GIF or WebP');
  const post = {
    id: newId('p'),
    author_id: ctx.state.user.id,
    title,
    body,
    created_at: now(),
  };

  if (!bytes) {
    await db.transaction(async (trx) => {
      await trx('posts').insert({ ...post, status: 'published' });
      await syncToCoop(trx, postRef(post.id));
    });
    return back(ctx, `/posts/${post.id}`, POST_CREATED.published);
  }
  const file = `${post.id}.${extOf(mime)}`;
  media.write(file, bytes);
  // Unpublished until the upload gate has looked at it; the gate needs the post to load.
  await db('posts').insert({
    ...post,
    image_file: file,
    image_mime: mime,
    status: 'held',
  });
  // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
  // author notified) by the library.
  const gate = await ts.media.check({
    bytes,
    ref: postRef(post.id),
    filename: file,
  });
  const status = GATE_STATUS[gate.verdict];
  // Blocked posts go to Coop too: its rules add the strike and keep the record.
  await db.transaction(async (trx) => {
    await trx('posts')
      .where('id', post.id)
      .update({
        status,
        gate: JSON.stringify({ ...gate, matches: undefined }),
      });
    await syncToCoop(trx, postRef(post.id));
  });
  back(ctx, `/posts/${post.id}`, POST_CREATED[status]);
});

router.get('/posts/:id', async (ctx) => {
  const post = await getPost(ctx.params.id);
  if (!visible(post, ctx.state.user)) return notFound(ctx, V.notAvailable());
  const comments = await db('comments')
    .join('users', 'users.id', 'comments.author_id')
    .select('comments.*', 'users.username')
    .where('post_id', post.id)
    .orderBy('comments.created_at');
  await ctx.page(
    pageTitle(post, ctx.state.user),
    V.postPage({
      user: ctx.state.user,
      active: await isActive(ctx),
      post,
      comments,
    }),
  );
});

router.get('/posts/:id/image', async (ctx) => {
  const post = await getPost(ctx.params.id);
  const canSee = post?.image_file && (post.status === 'published' || (post.author_id === ctx.state.user?.id && post.status !== 'deleted'));
  if (!canSee) return (ctx.status = 404);
  ctx.type = post.image_mime;
  ctx.set('cache-control', 'private, no-store');
  ctx.body = media.read(post.image_file);
});

// Only published posts can be edited: an author could otherwise swap in worse content after review.
const editable = (post, user) => post && post.author_id === user.id && post.status === 'published';
router.get('/posts/:id/edit', ...activeUser, async (ctx) => {
  const post = await getPost(ctx.params.id);
  if (!editable(post, ctx.state.user)) return notFound(ctx);
  await ctx.page('Edit', V.editPostForm({ post }));
});
router.post('/posts/:id/edit', ...activeUser, async (ctx) => {
  const post = await getPost(ctx.params.id);
  const title = field(ctx.request.body.title)?.trim();
  const body = field(ctx.request.body.body)?.trim();
  if (!editable(post, ctx.state.user)) return notFound(ctx);
  if (!title || !body) return back(ctx, `/posts/${post.id}/edit`, 'Title and body are required');
  await db.transaction(async (trx) => {
    await trx('posts').where({ id: post.id, status: 'published' }).update({ title, body, edited_at: now() });
    await syncToCoop(trx, postRef(post.id));
  });
  ctx.redirect(`/posts/${post.id}`);
});
router.post('/posts/:id/delete', requireUser, async (ctx) => {
  const post = await getPost(ctx.params.id);
  if (!post || post.author_id !== ctx.state.user.id) return notFound(ctx);
  if (post.status !== 'deleted') {
    await db.transaction(async (trx) => {
      await trx('posts').where('id', post.id).update({ status: 'deleted', image_file: null });
      await syncToCoop(trx, postRef(post.id));
    });
    if (post.image_file) media.delete(post.image_file);
  }
  back(ctx, '/me', 'Post deleted');
});

router.post('/posts/:id/comments', ...activeUser, async (ctx) => {
  const post = await getPost(ctx.params.id);
  if (!post || post.status !== 'published') return notFound(ctx);
  const body = field(ctx.request.body.body)?.trim();
  if (!body) return back(ctx, `/posts/${post.id}`, 'Comment is empty');
  const c = {
    id: newId('c'),
    post_id: post.id,
    author_id: ctx.state.user.id,
    body,
    status: 'published',
    created_at: now(),
  };
  await db.transaction(async (trx) => {
    await trx('comments').insert(c);
    await syncToCoop(trx, ts.ref('comment', c.id));
  });
  ctx.redirect(`/posts/${post.id}#${c.id}`);
});
router.post('/comments/:id/delete', requireUser, async (ctx) => {
  const c = await db('comments').where('id', ctx.params.id).first();
  if (!c || c.author_id !== ctx.state.user.id) return notFound(ctx);
  await db.transaction(async (trx) => {
    await trx('comments').where('id', c.id).whereNot('status', 'deleted').update({ status: 'deleted' });
    await syncToCoop(trx, ts.ref('comment', c.id));
  });
  back(ctx, `/posts/${c.post_id}`, 'Comment deleted');
});

router.get('/users/:username', async (ctx) => {
  const profileUser = await db('users').where('username', ctx.params.username).first();
  if (!profileUser) return notFound(ctx, '<p>No such user.</p>');
  const posts = await postsWithAuthor().where({ author_id: profileUser.id, 'posts.status': 'published' }).orderBy('posts.created_at', 'desc');
  await ctx.page(`@${profileUser.username}`, V.profile({ user: ctx.state.user, profileUser, posts }));
});

router.get('/me', requireUser, async (ctx) => {
  const posts = await db('posts').where('author_id', ctx.state.user.id).whereNot('status', 'deleted').orderBy('created_at', 'desc');
  // The decision on each post its author can appeal, or has appealed.
  const decisions = new Map();
  for (const p of posts)
    decisions.set(
      p.id,
      (await ts.status(postRef(p.id))).enforcements.find((e) => e.canAppeal || e.appeal),
    );
  await ctx.page('My posts', V.myPosts({ posts, decisions }));
});

// Reports, notifications and appeals are @tskit/ui elements talking to /tskit/api.
router.get('/reports', requireUser, (ctx) => ctx.page('My reports', V.myReports()));
router.get('/notifications', requireUser, (ctx) => ctx.page('Notifications', V.notificationsPage()));
router.get('/account', requireUser, (ctx) => ctx.page('Account', V.accountPage()));

// Introspection for the E2E suite (async Coop round trips). Off by default.
if (process.env.ENABLE_DEBUG_ROUTES === '1') {
  const rows = {
    post: async (id) => {
      const p = await db('posts').where({ id }).first();
      return p && { status: p.status, owner: p.author_id, gate: p.gate };
    },
    comment: async (id) => {
      const c = await db('comments').where({ id }).first();
      return c && { status: c.status, owner: c.author_id };
    },
    user: async (id) => {
      const u = await db('users').where({ id }).first();
      return u && { status: u.suspended_at ? 'suspended' : 'active', owner: u.id };
    },
  };
  router.get('/_debug/items/:entity/:id', async (ctx) => {
    const row = Object.hasOwn(rows, ctx.params.entity) ? await rows[ctx.params.entity](ctx.params.id) : undefined;
    if (!row) {
      ctx.status = 404;
      ctx.body = { error: 'Not found' };
      return;
    }
    ctx.body = await debugItem(ts, ts.ref(ctx.params.entity, ctx.params.id), row);
  });
}

app.use(bodyParser({ enableTypes: ['form'] }));
app.use(router.routes());
app.use(router.allowedMethods());
app.use(async (ctx) => {
  if (ctx.status === 404 && ctx.body == null) await notFound(ctx);
});

// All interfaces: HMA's Docker container fetches media from the host's bridge address.
const server = app.listen(PORT, '0.0.0.0', () =>
  console.log(`Listening on ${APP_URL} (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId}${WORKER ? '' : ', web only'})`),
);

// Stop taking requests and let in-flight ones finish, then the sync worker and in-flight sends to
// Coop (claims of sends cut short expire on their own), then the database.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    new Promise((done) => server.close(done))
      .then(() => worker?.stop())
      .then(() => ts.close())
      .then(() => db.destroy())
      .finally(() => process.exit(0));
  });
}
