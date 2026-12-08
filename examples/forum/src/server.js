import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireActive, tskitRouter } from '@tskit/express';
import express from 'express';

import { newId, now, openDb, tx } from './db.js';
import { makeTrustSafety } from './trust-safety.js';
import * as V from './views.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 4100);
const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const DB_PATH = process.env.DB_PATH ?? join(root, '.data', 'forum.sqlite');

const db = openDb(DB_PATH);
let ts;
try {
  ts = makeTrustSafety({ db, appUrl: APP_URL });
} catch (e) {
  console.error(`${e.message}\nRun \`pnpm sync\` first and set COOP_API_KEY (see .env.example).`);
  process.exit(1);
}
const userRef = (id) => ts.ref('user', id);

// Sessions: opaque random id in a cookie, row in SQLite.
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
const sessionUser = (req) => {
  const sid = cookies(req).sid;
  return sid ? db.prepare('SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id = ?').get(sid) : undefined;
};

const app = express();
app.disable('x-powered-by');
// Coop webhooks need the raw body, so the router goes before any body parser.
app.use(tskitRouter(ts, { getUser: sessionUser }));
app.use(express.urlencoded({ extended: false }));

app.use((req, res, next) => {
  req.user = sessionUser(req);
  res.page = (title, body) => {
    const me = req.user ? ts.me(userRef(req.user.id)) : null;
    res.send(V.layout({ title, user: req.user, me, flash: req.query.flash, body }));
  };
  next();
});

const requireUser = (req, res, next) => (req.user ? next() : res.redirect('/login'));
const activeUser = [
  requireUser,
  requireActive(ts, { getUser: (req) => req.user, onBlocked: (req, res) => res.status(403).page('Suspended', '<p>Your account is suspended.</p>') }),
];
const isActive = (user) => Boolean(user && ts.isActive(userRef(user.id)));
const back = (res, path, flash) => res.redirect(`${path}${flash ? `${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : ''}`);
const notFound = (res, text = 'Not found.') => res.status(404).page('Not found', `<p>${text}</p>`);

const startSession = (res, userId) => {
  const sid = randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO sessions (id, user_id, created_at) VALUES (?, ?, ?)').run(sid, userId, now());
  res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
};

app.get('/signup', (req, res) => res.page('Sign up', V.authForm({ mode: 'signup' })));
app.post('/signup', (req, res) => {
  const { username, password, bio = '' } = req.body;
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(username ?? '') || (password ?? '').length < 6) {
    return res.status(400).page('Sign up', V.authForm({ mode: 'signup', error: 'Invalid username or password' }));
  }
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
    return res.status(409).page('Sign up', V.authForm({ mode: 'signup', error: 'Username taken' }));
  }
  const user = { id: newId('u'), username, password_hash: hashPassword(password), bio, created_at: now() };
  tx(db, () => {
    db.prepare('INSERT INTO users (id, username, password_hash, bio, created_at) VALUES (:id, :username, :password_hash, :bio, :created_at)').run(user);
    ts.submit(userRef(user.id));
  });
  startSession(res, user.id);
  res.redirect('/');
});
app.get('/login', (req, res) => res.page('Log in', V.authForm({ mode: 'login' })));
app.post('/login', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(req.body.username ?? '');
  if (!user || !checkPassword(req.body.password ?? '', user.password_hash)) {
    return res.status(401).page('Log in', V.authForm({ mode: 'login', error: 'Wrong username or password' }));
  }
  startSession(res, user.id);
  res.redirect('/');
});
app.post('/logout', (req, res) => {
  const sid = cookies(req).sid;
  if (sid) db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
  res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
  res.redirect('/');
});

const POST_COLS = 'posts.*, users.username';
const getPost = (id) => db.prepare(`SELECT ${POST_COLS} FROM posts JOIN users ON users.id = posts.author_id WHERE posts.id = ?`).get(id);
const editable = (post, user) => post && post.author_id === user.id && !post.removed_at && !post.deleted_at;

app.get('/', (req, res) => {
  const posts = db
    .prepare(`SELECT ${POST_COLS} FROM posts JOIN users ON users.id = posts.author_id WHERE posts.deleted_at IS NULL ORDER BY posts.created_at DESC LIMIT 50`)
    .all();
  res.page('Home', V.home({ user: req.user, active: isActive(req.user), posts }));
});

// Every new, edited or deleted post/comment/user goes to Coop (ts.submit) in the same
// transaction as the write, so Coop's rules see it and moderators see the latest version.
app.post('/posts', activeUser, (req, res) => {
  const { title, body } = req.body;
  if (!title?.trim() || !body?.trim()) return back(res, '/', 'Title and body are required');
  const post = { id: newId('p'), author_id: req.user.id, title: title.trim(), body: body.trim(), created_at: now() };
  tx(db, () => {
    db.prepare('INSERT INTO posts (id, author_id, title, body, created_at) VALUES (:id, :author_id, :title, :body, :created_at)').run(post);
    ts.submit(ts.ref('post', post.id));
  });
  res.redirect(`/posts/${post.id}`);
});

app.get('/posts/:id', (req, res) => {
  const post = getPost(req.params.id);
  if (!post) return notFound(res, 'Post not found.');
  const comments = db
    .prepare('SELECT comments.*, users.username FROM comments JOIN users ON users.id = comments.author_id WHERE post_id = ? ORDER BY comments.created_at')
    .all(post.id);
  res.page(post.title, V.postPage({ user: req.user, active: isActive(req.user), post, comments }));
});

app.get('/posts/:id/edit', activeUser, (req, res) => {
  const post = getPost(req.params.id);
  if (!editable(post, req.user)) return notFound(res);
  res.page('Edit', V.editPostForm({ post }));
});
app.post('/posts/:id/edit', activeUser, (req, res) => {
  const post = getPost(req.params.id);
  // Removed content can't be edited: an author could otherwise swap in worse content after review.
  if (!editable(post, req.user)) return notFound(res);
  tx(db, () => {
    db.prepare('UPDATE posts SET title = ?, body = ?, edited_at = ? WHERE id = ?').run(req.body.title.trim(), req.body.body.trim(), now(), post.id);
    ts.submit(ts.ref('post', post.id));
  });
  res.redirect(`/posts/${post.id}`);
});
app.post('/posts/:id/delete', requireUser, (req, res) => {
  const post = getPost(req.params.id);
  if (!post || post.author_id !== req.user.id) return notFound(res);
  tx(db, () => {
    db.prepare('UPDATE posts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now(), post.id);
    ts.submit(ts.ref('post', post.id));
  });
  back(res, '/', 'Post deleted');
});

app.post('/posts/:id/comments', activeUser, (req, res) => {
  const post = getPost(req.params.id);
  if (!post || post.removed_at || post.deleted_at) return notFound(res);
  if (!req.body.body?.trim()) return back(res, `/posts/${post.id}`, 'Comment is empty');
  const c = { id: newId('c'), post_id: post.id, author_id: req.user.id, body: req.body.body.trim(), created_at: now() };
  tx(db, () => {
    db.prepare('INSERT INTO comments (id, post_id, author_id, body, created_at) VALUES (:id, :post_id, :author_id, :body, :created_at)').run(c);
    ts.submit(ts.ref('comment', c.id));
  });
  res.redirect(`/posts/${post.id}#${c.id}`);
});
app.post('/comments/:id/delete', requireUser, (req, res) => {
  const c = db.prepare('SELECT * FROM comments WHERE id = ?').get(req.params.id);
  if (!c || c.author_id !== req.user.id) return notFound(res);
  tx(db, () => {
    db.prepare('UPDATE comments SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now(), c.id);
    ts.submit(ts.ref('comment', c.id));
  });
  back(res, `/posts/${c.post_id}`, 'Comment deleted');
});

app.get('/users/:username', (req, res) => {
  const profileUser = db.prepare('SELECT * FROM users WHERE username = ?').get(req.params.username);
  if (!profileUser) return notFound(res, 'No such user.');
  const posts = db
    .prepare(
      `SELECT ${POST_COLS} FROM posts JOIN users ON users.id = posts.author_id
       WHERE author_id = ? AND posts.deleted_at IS NULL ORDER BY posts.created_at DESC`,
    )
    .all(profileUser.id);
  res.page(`@${profileUser.username}`, V.profile({ user: req.user, profileUser, posts }));
});

// Reports, notifications and appeals are @tskit/ui elements talking to /tskit/api.
app.get('/reports', requireUser, (req, res) => res.page('My reports', V.myReports()));
app.get('/notifications', requireUser, (req, res) => res.page('Notifications', V.notificationsPage()));
app.get('/account', requireUser, (req, res) => res.page('Account', V.accountPage()));

// Introspection for the E2E tests (async Coop round-trips). Off by default.
if (process.env.ENABLE_DEBUG_ROUTES === '1') {
  app.get('/_debug/state', (req, res) => res.json({ outbox: ts.outbox.pending(), webhooks: ts.webhookEvents(50) }));
}

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).send('Internal error');
});

app.listen(PORT, () => console.log(`Forum listening on ${APP_URL} (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId})`));
