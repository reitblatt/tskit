import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';

import { CoopClient } from './coop/client.js';
import { forumCoopConfig } from './coop/config-spec.js';
import { makeMapper } from './coop/mapping.js';
import { makeOutbox } from './coop/outbox.js';
import { makeSubmissions } from './coop/submissions.js';
import { makeCoopWebhookRouter } from './coop/webhooks.js';
import { newId, now, openDb, tx } from './db.js';
import { makeModeration } from './moderation.js';
import * as V from './views.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 4100);
const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const COOP_URL = process.env.COOP_URL ?? 'http://localhost:8080';
const DB_PATH = process.env.DB_PATH ?? join(root, '.data', 'forum.sqlite');

// ---- Coop wiring ----------------------------------------------------------
const coopConfigPath = join(root, '.data', 'coop.json');
let coopConfig;
try {
  coopConfig = JSON.parse(readFileSync(coopConfigPath, 'utf8'));
} catch {
  console.error(`Missing ${coopConfigPath}. Run \`pnpm setup:coop\` first.`);
  process.exit(1);
}
if (!process.env.COOP_API_KEY) {
  console.error('COOP_API_KEY is not set (see .env.example).');
  process.exit(1);
}

const policies = forumCoopConfig.policies.map((p) => ({ key: p.key, name: p.name, id: coopConfig.policies[p.key].id }));
const policyByKey = Object.fromEntries(policies.map((p) => [p.key, p]));
const policiesById = Object.fromEntries(policies.map((p) => [p.id, p]));

const db = openDb(DB_PATH);
const coop = new CoopClient({ baseUrl: COOP_URL, apiKey: process.env.COOP_API_KEY });
const mapper = makeMapper({ coopConfig, appUrl: APP_URL });
const outbox = makeOutbox({ db, coop });
const submissions = makeSubmissions({ db, mapper, policyIdFor: (key) => policyByKey[key]?.id });
const moderation = makeModeration({ db, mapper, outbox, policiesById, appUrl: APP_URL });

// ---- App ------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');

// Coop webhooks need the raw body for signature verification, so mount
// them before any body parser.
app.use(
  '/webhooks/coop',
  makeCoopWebhookRouter({ db, publicKeyPem: coopConfig.publicSigningKey, moderation }),
);
app.use((req, res, next) => {
  outbox.kick(); // also deliver anything enqueued by the webhook handlers
  next();
});

app.use(express.urlencoded({ extended: false }));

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

app.use((req, res, next) => {
  const sid = cookies(req).sid;
  req.user = sid
    ? db.prepare('SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id = ?').get(sid)
    : undefined;
  res.page = (title, body, extra = {}) => {
    const unread = req.user
      ? db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(req.user.id).n
      : 0;
    const flash = req.query.flash;
    res.send(V.layout({ title, user: req.user, unread, flash, body, ...extra }));
  };
  next();
});

const requireUser = (req, res, next) => (req.user ? next() : res.redirect('/login'));
const requireActive = (req, res, next) =>
  !req.user ? res.redirect('/login') : req.user.suspended_at ? res.status(403).page('Suspended', '<p>Your account is suspended.</p>') : next();
const back = (res, path, flash) => res.redirect(`${path}${flash ? `${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : ''}`);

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
    outbox.enqueue('item', user.id, { items: [mapper.userItem(user)] });
  });
  outbox.kick();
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
app.get('/', (req, res) => {
  const posts = db
    .prepare(`SELECT ${POST_COLS} FROM posts JOIN users ON users.id = posts.author_id WHERE posts.deleted_at IS NULL ORDER BY posts.created_at DESC LIMIT 50`)
    .all();
  res.page('Home', V.home({ user: req.user, posts }));
});

app.post('/posts', requireActive, (req, res) => {
  const { title, body } = req.body;
  if (!title?.trim() || !body?.trim()) return back(res, '/', 'Title and body are required');
  const post = { id: newId('p'), author_id: req.user.id, title: title.trim(), body: body.trim(), created_at: now() };
  tx(db, () => {
    db.prepare('INSERT INTO posts (id, author_id, title, body, created_at) VALUES (:id, :author_id, :title, :body, :created_at)').run(post);
    // Proactive: every new post goes to Coop so its rules can evaluate it.
    outbox.enqueue('item', post.id, { items: [mapper.postItem(post)] });
  });
  outbox.kick();
  res.redirect(`/posts/${post.id}`);
});

const getPost = (id) => db.prepare(`SELECT ${POST_COLS} FROM posts JOIN users ON users.id = posts.author_id WHERE posts.id = ?`).get(id);

app.get('/posts/:id', (req, res) => {
  const post = getPost(req.params.id);
  if (!post) return res.status(404).page('Not found', '<p>Post not found.</p>');
  const comments = db
    .prepare('SELECT comments.*, users.username FROM comments JOIN users ON users.id = comments.author_id WHERE post_id = ? ORDER BY comments.created_at')
    .all(post.id);
  res.page(post.title, V.postPage({ user: req.user, post, comments }));
});

app.get('/posts/:id/edit', requireActive, (req, res) => {
  const post = getPost(req.params.id);
  if (!post || post.author_id !== req.user.id || post.removed_at || post.deleted_at) return res.status(404).page('Not found', '<p>Not found.</p>');
  res.page('Edit', V.editPostForm({ post }));
});
app.post('/posts/:id/edit', requireActive, (req, res) => {
  const post = getPost(req.params.id);
  // Removed content can't be edited (otherwise an author could "fix" it
  // and dodge the appeal process, or swap in worse content after review).
  if (!post || post.author_id !== req.user.id || post.removed_at || post.deleted_at) return res.status(404).page('Not found', '<p>Not found.</p>');
  tx(db, () => {
    db.prepare('UPDATE posts SET title = ?, body = ?, edited_at = ?, version = version + 1 WHERE id = ?').run(req.body.title.trim(), req.body.body.trim(), now(), post.id);
    // Re-submit so Coop's copy (shown to moderators for pending jobs) is current.
    outbox.enqueue('item', post.id, { items: [mapper.postItem(getPost(post.id))] });
  });
  outbox.kick();
  res.redirect(`/posts/${post.id}`);
});
app.post('/posts/:id/delete', requireUser, (req, res) => {
  const post = getPost(req.params.id);
  if (!post || post.author_id !== req.user.id) return res.status(404).page('Not found', '<p>Not found.</p>');
  tx(db, () => {
    db.prepare('UPDATE posts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now(), post.id);
    // Tell Coop via the item's isDeleted role field.
    outbox.enqueue('item', post.id, { items: [mapper.postItem(getPost(post.id))] });
  });
  outbox.kick();
  back(res, '/', 'Post deleted');
});

app.post('/posts/:id/comments', requireActive, (req, res) => {
  const post = getPost(req.params.id);
  if (!post || post.removed_at || post.deleted_at) return res.status(404).page('Not found', '<p>Not found.</p>');
  if (!req.body.body?.trim()) return back(res, `/posts/${post.id}`, 'Comment is empty');
  const c = { id: newId('c'), post_id: post.id, author_id: req.user.id, body: req.body.body.trim(), created_at: now() };
  tx(db, () => {
    db.prepare('INSERT INTO comments (id, post_id, author_id, body, created_at) VALUES (:id, :post_id, :author_id, :body, :created_at)').run(c);
    outbox.enqueue('item', c.id, { items: [mapper.commentItem(c)] });
  });
  outbox.kick();
  res.redirect(`/posts/${post.id}#${c.id}`);
});
app.post('/comments/:id/delete', requireUser, (req, res) => {
  const c = db.prepare('SELECT * FROM comments WHERE id = ?').get(req.params.id);
  if (!c || c.author_id !== req.user.id) return res.status(404).page('Not found', '<p>Not found.</p>');
  tx(db, () => {
    db.prepare('UPDATE comments SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now(), c.id);
    outbox.enqueue('item', c.id, { items: [mapper.commentItem(db.prepare('SELECT * FROM comments WHERE id = ?').get(c.id))] });
  });
  outbox.kick();
  back(res, `/posts/${c.post_id}`, 'Comment deleted');
});

app.get('/users/:username', (req, res) => {
  const profileUser = db.prepare('SELECT * FROM users WHERE username = ?').get(req.params.username);
  if (!profileUser) return res.status(404).page('Not found', '<p>No such user.</p>');
  const posts = db
    .prepare(`SELECT ${POST_COLS} FROM posts JOIN users ON users.id = posts.author_id WHERE author_id = ? AND posts.deleted_at IS NULL ORDER BY posts.created_at DESC`)
    .all(profileUser.id);
  res.page(`@${profileUser.username}`, V.profile({ user: req.user, profileUser, posts }));
});

// ---- Reporting --------------------------------------------------------------
const TARGET_SQL = {
  post: 'SELECT * FROM posts WHERE id = ? AND deleted_at IS NULL AND removed_at IS NULL',
  comment: 'SELECT * FROM comments WHERE id = ? AND deleted_at IS NULL AND removed_at IS NULL',
  user: 'SELECT * FROM users WHERE id = ?',
};
const loadTarget = (kind, id) => (TARGET_SQL[kind] ? db.prepare(TARGET_SQL[kind]).get(id) : undefined);
const ownerOf = (kind, t) => (kind === 'user' ? t.id : t.author_id);

app.get('/report/:kind/:id', requireActive, (req, res) => {
  const target = loadTarget(req.params.kind, req.params.id);
  if (!target) return res.status(404).page('Not found', '<p>Nothing to report.</p>');
  res.page('Report', V.reportForm({ kind: req.params.kind, target, policies }));
});
app.post('/report/:kind/:id', requireActive, (req, res) => {
  const { kind, id } = req.params;
  const target = loadTarget(kind, id);
  if (!target) return res.status(404).page('Not found', '<p>Nothing to report.</p>');
  if (ownerOf(kind, target) === req.user.id) return res.status(400).page('Report', '<p>You cannot report yourself.</p>');
  if (!policyByKey[req.body.policy]) {
    return res.status(400).page('Report', V.reportForm({ kind, target, policies, error: 'Pick a reason' }));
  }
  const report = {
    id: newId('r'),
    reporter_id: req.user.id,
    target_kind: kind,
    target_id: id,
    target_version: target.version ?? null,
    policy_key: req.body.policy,
    reason: (req.body.reason ?? '').trim().slice(0, 1000),
    created_at: now(),
  };
  try {
    tx(db, () => {
      db.prepare(
        `INSERT INTO reports (id, reporter_id, target_kind, target_id, target_version, policy_key, reason, created_at)
         VALUES (:id, :reporter_id, :target_kind, :target_id, :target_version, :policy_key, :reason, :created_at)`,
      ).run(report);
      // Snapshot the payload now: the moderator should see what the reporter saw.
      outbox.enqueue('report', report.id, submissions.buildReport(report));
    });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return back(res, '/reports', 'You already reported this; it is under review.');
    throw e;
  }
  outbox.kick();
  back(res, '/reports', 'Thanks. Your report was sent to our moderators.');
});

app.get('/reports', requireUser, (req, res) => {
  const reports = db.prepare('SELECT * FROM reports WHERE reporter_id = ? ORDER BY created_at DESC').all(req.user.id);
  for (const r of reports) r.policy_name = policyByKey[r.policy_key]?.name ?? r.policy_key;
  res.page('My reports', V.myReports({ reports }));
});

app.get('/notifications', requireUser, (req, res) => {
  const notifications = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.user.id);
  res.page('Notifications', V.notificationsPage({ notifications }));
  db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(now(), req.user.id);
});

// ---- Appeals ------------------------------------------------------------------
app.get('/account', requireUser, (req, res) => {
  const actions = db
    .prepare(
      `SELECT m.*, a.status AS appeal_status FROM moderation_actions m
       LEFT JOIN appeals a ON a.moderation_action_id = m.id
       WHERE m.subject_user_id = ? ORDER BY m.created_at DESC`,
    )
    .all(req.user.id);
  res.page('Account', V.accountPage({ actions }));
});

const appealableAction = (user, actionId) => {
  const a = db.prepare('SELECT * FROM moderation_actions WHERE id = ?').get(actionId ?? '');
  if (!a || a.subject_user_id !== user.id || a.reversed_at || a.effect === 'warn-user') return null;
  return a;
};
app.get('/appeals/new', requireUser, (req, res) => {
  const action = appealableAction(req.user, req.query.action);
  if (!action) return res.status(404).page('Appeal', '<p>Nothing to appeal.</p>');
  if (db.prepare('SELECT 1 FROM appeals WHERE moderation_action_id = ?').get(action.id)) return back(res, '/account', 'You already appealed this decision.');
  const targetLabel = action.target_kind === 'user' ? 'your account' : `your ${action.target_kind}`;
  res.page('Appeal', V.appealForm({ action, targetLabel }));
});
app.post('/appeals', requireUser, (req, res) => {
  const action = appealableAction(req.user, req.body.action);
  if (!action) return res.status(404).page('Appeal', '<p>Nothing to appeal.</p>');
  const reason = (req.body.reason ?? '').trim();
  if (!reason) return back(res, `/appeals/new?action=${action.id}`, 'Please explain your appeal');
  const appeal = { id: newId('ap'), moderation_action_id: action.id, user_id: req.user.id, reason: reason.slice(0, 2000), created_at: now() };
  try {
    tx(db, () => {
      db.prepare('INSERT INTO appeals (id, moderation_action_id, user_id, reason, created_at) VALUES (:id, :moderation_action_id, :user_id, :reason, :created_at)').run(appeal);
      outbox.enqueue('appeal', appeal.id, submissions.buildAppeal(appeal, action));
    });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return back(res, '/account', 'You already appealed this decision.');
    throw e;
  }
  outbox.kick();
  back(res, '/account', 'Your appeal was submitted. We will notify you of the outcome.');
});

// Introspection for the E2E tests (async Coop round-trips). Off by default.
if (process.env.ENABLE_DEBUG_ROUTES === '1') {
  app.get('/_debug/state', (req, res) => {
    res.json({
      outbox: db.prepare(`SELECT kind, status, attempts, last_error FROM coop_outbox ORDER BY id DESC LIMIT 20`).all(),
      webhooks: db
        .prepare('SELECT id, kind, body, signature, outcome, error, received_at FROM webhook_events ORDER BY id DESC LIMIT 50')
        .all(),
    });
  });
}

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).send('Internal error');
});

outbox.start();
app.listen(PORT, () => console.log(`Forum listening on ${APP_URL} (Coop ${COOP_URL}, org ${coopConfig.orgId})`));
