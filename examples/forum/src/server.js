import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireActive, tskitRouter } from '@tskit/express';
import express from 'express';

import { createTables, DEFAULT_DATABASE_URL, ensureDatabase, newId, now, openDb } from './db.js';
import { makeTrustSafety, startQueue, syncToCoop, workSyncQueue } from './trust-safety.js';
import * as V from './views.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 4100);
const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
// FORUM_WORKER=0: a web-only process; another process runs the sync worker and tskit's poller.
const WORKER = process.env.FORUM_WORKER !== '0';

await ensureDatabase(DATABASE_URL);
const db = openDb(DATABASE_URL);
await createTables(db);
const boss = await startQueue(DATABASE_URL);
let ts;
try {
  ts = makeTrustSafety({ db, appUrl: APP_URL, boss, worker: WORKER });
} catch (e) {
  console.error(`${e.message}\nRun \`pnpm sync\` first and set COOP_API_KEY (see .env.example).`);
  process.exit(1);
}
// The tskit tables: an app with its own migration tool applies `tskit migrations sql` instead.
await ts.storage.migrate();
await ts.ready();
if (WORKER) await workSyncQueue(boss, ts);
const userRef = (id) => ts.ref('user', id);

// Sessions: opaque random id in a cookie, row in Postgres.
const hashPassword = (pw) => {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(pw, salt, 32).toString('hex')}`;
};
const checkPassword = (pw, stored) => {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(scryptSync(pw, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
};
const cookies = (req) =>
  Object.fromEntries((req.headers.cookie ?? '').split(';').filter(Boolean).map((c) => c.trim().split('=').map(decodeURIComponent)));
const sessionUser = async (req) => {
  const sid = cookies(req).sid;
  return sid
    ? db.selectFrom('sessions').innerJoin('users', 'users.id', 'sessions.user_id').selectAll('users').where('sessions.id', '=', sid).executeTakeFirst()
    : undefined;
};

const app = express();
app.disable('x-powered-by');
// Coop webhooks need the raw body, so the router goes before any body parser.
app.use(tskitRouter(ts, { getUser: sessionUser }));
app.use(express.urlencoded({ extended: false }));

app.use(async (req, res, next) => {
  req.user = await sessionUser(req);
  res.page = async (title, body) => {
    const me = req.user ? await ts.me(userRef(req.user.id)) : null;
    res.send(V.layout({ title, user: req.user, me, flash: req.query.flash, body }));
  };
  next();
});

const requireUser = (req, res, next) => (req.user ? next() : res.redirect('/login'));
const activeUser = [
  requireUser,
  requireActive(ts, { getUser: (req) => req.user, onBlocked: (req, res) => res.status(403).page('Suspended', '<p>Your account is suspended.</p>') }),
];
const isActive = async (user) => Boolean(user && (await ts.isActive(userRef(user.id))));
const back = (res, path, flash) => res.redirect(`${path}${flash ? `${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : ''}`);
const notFound = (res, text = 'Not found.') => res.status(404).page('Not found', `<p>${text}</p>`);

const startSession = async (res, userId) => {
  const sid = randomBytes(24).toString('base64url');
  await db.insertInto('sessions').values({ id: sid, user_id: userId, created_at: now() }).execute();
  res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
};

app.get('/signup', (req, res) => res.page('Sign up', V.authForm({ mode: 'signup' })));
app.post('/signup', async (req, res) => {
  const { username, password, bio = '' } = req.body;
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(username ?? '') || (password ?? '').length < 6) {
    return res.status(400).page('Sign up', V.authForm({ mode: 'signup', error: 'Invalid username or password' }));
  }
  if (await db.selectFrom('users').select('id').where('username', '=', username).executeTakeFirst()) {
    return res.status(409).page('Sign up', V.authForm({ mode: 'signup', error: 'Username taken' }));
  }
  const user = { id: newId('u'), username, password_hash: hashPassword(password), bio, created_at: now() };
  await db.transaction().execute(async (tx) => {
    await tx.insertInto('users').values(user).execute();
    await syncToCoop(boss, tx, userRef(user.id));
  });
  await startSession(res, user.id);
  res.redirect('/');
});
app.get('/login', (req, res) => res.page('Log in', V.authForm({ mode: 'login' })));
app.post('/login', async (req, res) => {
  const user = await db.selectFrom('users').selectAll().where('username', '=', req.body.username ?? '').executeTakeFirst();
  if (!user || !checkPassword(req.body.password ?? '', user.password_hash)) {
    return res.status(401).page('Log in', V.authForm({ mode: 'login', error: 'Wrong username or password' }));
  }
  await startSession(res, user.id);
  res.redirect('/');
});
app.post('/logout', async (req, res) => {
  const sid = cookies(req).sid;
  if (sid) await db.deleteFrom('sessions').where('id', '=', sid).execute();
  res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
  res.redirect('/');
});

const postsWithAuthor = () => db.selectFrom('posts').innerJoin('users', 'users.id', 'posts.author_id').selectAll('posts').select('users.username');
const getPost = (id) => postsWithAuthor().where('posts.id', '=', id).executeTakeFirst();
const editable = (post, user) => post && post.author_id === user.id && !post.removed_at && !post.deleted_at;

app.get('/', async (req, res) => {
  const posts = await postsWithAuthor().where('posts.deleted_at', 'is', null).orderBy('posts.created_at', 'desc').limit(50).execute();
  await res.page('Home', V.home({ user: req.user, active: await isActive(req.user), posts }));
});

// Every new, edited or deleted post/comment/user is queued for Coop (syncToCoop) in the same
// transaction as the write, so Coop's rules see it and moderators see the latest version.
app.post('/posts', activeUser, async (req, res) => {
  const { title, body } = req.body;
  if (!title?.trim() || !body?.trim()) return back(res, '/', 'Title and body are required');
  const post = { id: newId('p'), author_id: req.user.id, title: title.trim(), body: body.trim(), created_at: now() };
  await db.transaction().execute(async (tx) => {
    await tx.insertInto('posts').values(post).execute();
    await syncToCoop(boss, tx, ts.ref('post', post.id));
  });
  res.redirect(`/posts/${post.id}`);
});

app.get('/posts/:id', async (req, res) => {
  const post = await getPost(req.params.id);
  if (!post) return notFound(res, 'Post not found.');
  const comments = await db
    .selectFrom('comments')
    .innerJoin('users', 'users.id', 'comments.author_id')
    .selectAll('comments')
    .select('users.username')
    .where('post_id', '=', post.id)
    .orderBy('comments.created_at')
    .execute();
  await res.page(post.title, V.postPage({ user: req.user, active: await isActive(req.user), post, comments }));
});

app.get('/posts/:id/edit', activeUser, async (req, res) => {
  const post = await getPost(req.params.id);
  if (!editable(post, req.user)) return notFound(res);
  res.page('Edit', V.editPostForm({ post }));
});
app.post('/posts/:id/edit', activeUser, async (req, res) => {
  const post = await getPost(req.params.id);
  // Removed content can't be edited: an author could otherwise swap in worse content after review.
  if (!editable(post, req.user)) return notFound(res);
  await db.transaction().execute(async (tx) => {
    await tx.updateTable('posts').set({ title: req.body.title.trim(), body: req.body.body.trim(), edited_at: now() }).where('id', '=', post.id).execute();
    await syncToCoop(boss, tx, ts.ref('post', post.id));
  });
  res.redirect(`/posts/${post.id}`);
});
app.post('/posts/:id/delete', requireUser, async (req, res) => {
  const post = await getPost(req.params.id);
  if (!post || post.author_id !== req.user.id) return notFound(res);
  await db.transaction().execute(async (tx) => {
    await tx.updateTable('posts').set({ deleted_at: now() }).where('id', '=', post.id).where('deleted_at', 'is', null).execute();
    await syncToCoop(boss, tx, ts.ref('post', post.id));
  });
  back(res, '/', 'Post deleted');
});

app.post('/posts/:id/comments', activeUser, async (req, res) => {
  const post = await getPost(req.params.id);
  if (!post || post.removed_at || post.deleted_at) return notFound(res);
  if (!req.body.body?.trim()) return back(res, `/posts/${post.id}`, 'Comment is empty');
  const c = { id: newId('c'), post_id: post.id, author_id: req.user.id, body: req.body.body.trim(), created_at: now() };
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
    await tx.updateTable('comments').set({ deleted_at: now() }).where('id', '=', c.id).where('deleted_at', 'is', null).execute();
    await syncToCoop(boss, tx, ts.ref('comment', c.id));
  });
  back(res, `/posts/${c.post_id}`, 'Comment deleted');
});

app.get('/users/:username', async (req, res) => {
  const profileUser = await db.selectFrom('users').selectAll().where('username', '=', req.params.username).executeTakeFirst();
  if (!profileUser) return notFound(res, 'No such user.');
  const posts = await postsWithAuthor().where('author_id', '=', profileUser.id).where('posts.deleted_at', 'is', null).orderBy('posts.created_at', 'desc').execute();
  await res.page(`@${profileUser.username}`, V.profile({ user: req.user, profileUser, posts }));
});

// Reports, notifications and appeals are @tskit/ui elements talking to /tskit/api.
app.get('/reports', requireUser, (req, res) => res.page('My reports', V.myReports()));
app.get('/notifications', requireUser, (req, res) => res.page('Notifications', V.notificationsPage()));
app.get('/account', requireUser, (req, res) => res.page('Account', V.accountPage()));

// Introspection for the E2E tests (async Coop round-trips). Off by default.
if (process.env.ENABLE_DEBUG_ROUTES === '1') {
  app.get('/_debug/state', async (req, res) => res.json({ webhooks: await ts.webhookEvents(50) }));
}

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).send('Internal error');
});

const server = app.listen(PORT, () => console.log(`Forum listening on ${APP_URL} (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId})`));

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
