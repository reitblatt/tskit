import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { env, loadCoopConfig } from './config.js';
import { openDb, now, newId } from './db.js';
import { MediaStore } from './media.js';
import { CoopClient } from './ts/coopClient.js';
import { CoopOutbox } from './ts/outbox.js';
import { Moderation } from './ts/moderation.js';
import { makeCoopVerifier } from './ts/webhookVerify.js';
import * as V from './views.js';

const E = env();
const cfg = loadCoopConfig();
const db = openDb(E.dataDir);
const media = new MediaStore({ dataDir: E.dataDir, appUrl: E.mediaBaseUrl, secret: E.mediaSecret });
const coop = new CoopClient({ baseUrl: E.coopUrl, apiKey: E.coopApiKey });
const outbox = new CoopOutbox({ db, coop });
const moderation = new Moderation({ db, media, outbox, cfg, env: E });
const verifyCoop = makeCoopVerifier(cfg.publicSigningKey);

const app = express();
app.disable('x-powered-by');

// ------------------------------------------------------------------ webhooks (raw body for signatures)
// [glue] Signature check needs the exact bytes Coop signed, so these routes must not use a JSON parser.
const rawJson = express.raw({ type: '*/*', limit: '1mb' });
function coopWebhook(handler) {
  return async (req, res) => {
    const sig = req.get('coop-signature');
    if (!verifyCoop(req.body, sig)) {
      console.warn(`[webhook] ${req.path}: bad or missing Coop-Signature`);
      // 401 is a 4xx, so Coop will not retry; fine for forged requests.
      return res.status(401).json({ error: 'invalid signature' });
    }
    let body;
    try {
      body = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'invalid json' });
    }
    try {
      const { status, outcome } = await handler(body, req.body);
      res.status(status).json({ outcome });
    } catch (e) {
      console.error(`[webhook] ${req.path} failed:`, e);
      res.status(500).json({ error: 'temporary failure' }); // 5xx -> Coop retries (briefly)
    }
  };
}
app.post('/webhooks/coop/action', rawJson, coopWebhook((b, raw) => moderation.handleAction(b, raw)));
app.post('/webhooks/coop/ignore', rawJson, coopWebhook((b, raw) => moderation.handleIgnore(b, raw)));
app.post('/webhooks/coop/appeal', rawJson, coopWebhook((b, raw) => moderation.handleAppealDecision(b, raw)));

// ------------------------------------------------------------------ media
// Signed URLs for Coop/HMA/moderators: bypass visibility rules (see media.js).
app.get('/media/:file', (req, res) => {
  const photoId = req.params.file.replace(/\.[a-z]+$/, '');
  if (!media.verify(photoId, req.query.exp, req.query.sig)) return res.status(403).end();
  const p = moderation.getPhoto(photoId);
  if (!p?.file) return res.status(404).end();
  res.type(p.mime).set('cache-control', 'private, no-store').send(media.read(p.file));
});

// ------------------------------------------------------------------ sessions (signed cookie)
app.use(express.urlencoded({ extended: false }));
const sign = (v) => `${v}.${crypto.createHmac('sha256', E.sessionSecret).update(v).digest('base64url')}`;
function currentUser(req) {
  const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith('sid='))?.slice(4);
  if (!raw) return null;
  const v = decodeURIComponent(raw);
  const id = v.slice(0, v.lastIndexOf('.'));
  if (sign(id) !== v) return null;
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
}
app.use((req, res, next) => {
  req.user = currentUser(req);
  res.page = (title, body, status = 200) => {
    const unread = req.user ? db.prepare('SELECT COUNT(*) n FROM notifications WHERE user_id = ?').get(req.user.id).n : 0;
    res.status(status).type('html').send(V.layout({ title, user: req.user, unread, body, flash: req.query.msg }));
  };
  next();
});
const needUser = (req, res, next) => (req.user ? next() : res.redirect('/login'));
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
const checkPw = (pw, stored) => hashPw(pw, stored.split(':')[0]) === stored;
const login = (res, user) => res.set('set-cookie', `sid=${encodeURIComponent(sign(user.id))}; Path=/; HttpOnly; SameSite=Lax`);

app.get('/signup', (req, res) => res.page('Sign up', V.authForm('signup')));
app.post('/signup', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.redirect('/signup?msg=Missing+fields');
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return res.redirect('/signup?msg=Username+taken');
  const user = { id: newId('u'), username, created_at: now() };
  db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)').run(user.id, username, hashPw(password), user.created_at);
  moderation.onSignup(user);
  login(res, user).redirect('/');
});
app.get('/login', (req, res) => res.page('Log in', V.authForm('login')));
app.post('/login', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(req.body.username ?? '');
  if (!user || !checkPw(req.body.password ?? '', user.password_hash)) return res.redirect('/login?msg=Wrong+username+or+password');
  login(res, user).redirect('/');
});
app.post('/logout', (req, res) => res.set('set-cookie', 'sid=; Path=/; Max-Age=0').redirect('/'));

// ------------------------------------------------------------------ pages
app.get('/', (req, res) => {
  const photos = db.prepare(`SELECT p.*, u.username FROM photos p JOIN users u ON u.id = p.owner_id
    WHERE p.status = 'published' AND u.status = 'active' ORDER BY p.created_at DESC LIMIT 60`).all();
  res.page('Feed', V.feed(photos));
});

app.get('/upload', needUser, (req, res) => res.page('Upload', V.uploadForm(req.user.status === 'suspended')));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
app.post('/upload', needUser, upload.single('image'), async (req, res) => {
  if (req.user.status === 'suspended') return res.redirect('/upload');
  const f = req.file;
  const mime = f && sniffImage(f.buffer);
  if (!mime) return res.redirect('/upload?msg=Please+choose+a+PNG,+JPEG,+GIF+or+WebP+image');
  const photo = await moderation.upload({ user: req.user, bytes: f.buffer, mime, caption: (req.body.caption ?? '').slice(0, 500) });
  const msg = { published: 'Photo published.', held: 'Your photo is being reviewed and is only visible to you for now.', blocked: 'Your photo was not published: it matches an image that is not allowed.' }[photo.status];
  res.redirect(`/me?msg=${encodeURIComponent(msg)}`);
});

app.get('/me', needUser, (req, res) => {
  const photos = db.prepare(`SELECT * FROM photos WHERE owner_id = ? AND status != 'deleted' ORDER BY created_at DESC`).all(req.user.id);
  const appeals = new Map(db.prepare('SELECT * FROM appeals WHERE user_id = ? ORDER BY created_at').all(req.user.id).map((a) => [a.photo_id, a]));
  res.page('My photos', V.myPhotos(photos, appeals));
});

app.get('/notifications', needUser, (req, res) => {
  res.page('Notifications', V.notifications(db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC').all(req.user.id)));
});

function visibleTo(p, user) {
  if (!p) return false;
  if (user && user.id === p.owner_id) return p.status !== 'deleted' && Boolean(p.file);
  return p.status === 'published';
}
app.get('/p/:id', (req, res) => {
  const p = db.prepare('SELECT p.*, u.username FROM photos p JOIN users u ON u.id = p.owner_id WHERE p.id = ?').get(req.params.id);
  const canSee = visibleTo(p, req.user);
  res.page('Photo', V.photoPage(p ?? {}, { user: req.user, canSee }), canSee ? 200 : 404);
});
app.get('/p/:id/image', (req, res) => {
  const p = moderation.getPhoto(req.params.id);
  if (!visibleTo(p, req.user)) return res.status(404).end();
  res.type(p.mime).set('cache-control', 'private, no-store').send(media.read(p.file));
});
app.post('/p/:id/report', needUser, (req, res) => {
  const p = moderation.getPhoto(req.params.id);
  if (!p || p.status !== 'published') return res.redirect('/?msg=Photo+not+found');
  moderation.report({ reporter: req.user, photo: p, reason: req.body.reason });
  res.redirect(`/p/${p.id}?msg=${encodeURIComponent('Thanks, our moderators will take a look.')}`);
});
app.post('/p/:id/appeal', needUser, (req, res) => {
  const p = moderation.getPhoto(req.params.id);
  if (!p || p.owner_id !== req.user.id) return res.redirect('/me');
  try {
    moderation.appeal({ user: req.user, photo: p, reason: req.body.reason });
    res.redirect('/me?msg=Appeal+submitted');
  } catch (e) {
    res.redirect(`/me?msg=${encodeURIComponent(e.message)}`);
  }
});
app.post('/p/:id/delete', needUser, (req, res) => {
  const p = moderation.getPhoto(req.params.id);
  if (p && p.owner_id === req.user.id) moderation.deleteByOwner(p);
  res.redirect('/me?msg=Deleted');
});

// Debug/test endpoint: what the app knows about a photo's moderation history.
if (process.env.NODE_ENV !== 'production') app.get('/debug/photos/:id', (req, res) => {
  const p = moderation.getPhoto(req.params.id);
  if (!p) return res.status(404).json({});
  const events = db.prepare('SELECT source, effect, outcome, received_at FROM moderation_events WHERE photo_id = ? ORDER BY id').all(p.id);
  res.json({ ...p, events });
});
app.get('/healthz', (req, res) => res.json({ ok: true }));

function sniffImage(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

outbox.start();
app.listen(E.port, () => console.log(`photos app on ${E.appUrl} (org ${cfg.orgId})`));
