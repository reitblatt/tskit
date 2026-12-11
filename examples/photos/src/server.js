import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { requireActive, tskitRouter } from '@tskit/express';
import { createMediaSigner } from '@tskit/media';
import express from 'express';
import multer from 'multer';

import { newId, now, openDb } from './db.js';
import { extOf, makeTrustSafety } from './trust-safety.js';
import * as V from './views.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = Number(process.env.PORT ?? 4200);
const APP_URL = (process.env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR ?? '.data');
// No defaults: with a known secret anyone could forge a session cookie or a media URL.
for (const name of ['SESSION_SECRET', 'MEDIA_URL_SECRET']) {
  if ((process.env[name] ?? '').length < 32) {
    console.error(`${name} must be set to at least 32 random characters (openssl rand -hex 32); see .env.example.`);
    process.exit(1);
  }
}
const SESSION_SECRET = process.env.SESSION_SECRET;

const db = await openDb(DATA_DIR);
const mediaDir = path.join(DATA_DIR, 'media');
fs.mkdirSync(mediaDir, { recursive: true });
const media = {
  write: (file, bytes) => fs.writeFileSync(path.join(mediaDir, file), bytes),
  read: (file) => fs.readFileSync(path.join(mediaDir, file)),
  delete: (file) => fs.rmSync(path.join(mediaDir, file), { force: true }),
};
// HMA runs in Docker and fetches these too, so the base URL must be reachable from its
// container (and from moderators' browsers), not `localhost`.
const signer = createMediaSigner({ secret: process.env.MEDIA_URL_SECRET, baseUrl: process.env.MEDIA_BASE_URL ?? APP_URL });
let ts;
try {
  ts = makeTrustSafety({ db, media, signer });
} catch (e) {
  console.error(`${e.message}\nRun \`pnpm sync --yes\` first and set COOP_API_KEY (see .env.example).`);
  process.exit(1);
}
// The tskit tables: an app with its own migration tool applies `tskit migrations sql` instead.
await ts.storage.migrate();
await ts.ready();
const photoRef = (id) => ts.ref('photo', id);
const getPhoto = (id) => db.selectFrom('photos').selectAll().where('id', '=', id).executeTakeFirst();
const photoWithOwner = () => db.selectFrom('photos as p').innerJoin('users as u', 'u.id', 'p.owner_id').selectAll('p').select('u.username');

const app = express();
app.disable('x-powered-by');

// ------------------------------------------------------------------ sessions (signed cookie)
const sign = (v) => `${v}.${crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url')}`;
const safeEqual = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
async function currentUser(req) {
  const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith('sid='))?.slice(4);
  if (!raw) return null;
  const v = decodeURIComponent(raw);
  const id = v.slice(0, v.lastIndexOf('.'));
  if (!safeEqual(sign(id), v)) return null;
  return (await db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst()) ?? null;
}

// Coop's webhooks need the raw body: the router goes before any body parser.
app.use(tskitRouter(ts, { getUser: currentUser }));

// Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire.
app.get('/media/:file', async (req, res) => {
  const p = await getPhoto(signer.verifyRequest(req.params.file, req.query) ?? '');
  if (!p?.file) return res.status(p === undefined ? 403 : 404).end();
  res.type(p.mime).set('cache-control', 'private, no-store').send(media.read(p.file));
});

app.use(express.urlencoded({ extended: false }));
app.use(async (req, res, next) => {
  req.user = await currentUser(req);
  res.page = async (title, body, status = 200) => {
    const me = req.user && (await ts.me(ts.ref('user', req.user.id)));
    res.status(status).type('html').send(V.layout({ title, user: req.user, me, body, flash: req.query.msg }));
  };
  next();
});
const needUser = (req, res, next) => (req.user ? next() : res.redirect('/login'));
const active = requireActive(ts, { getUser: (req) => req.user, onBlocked: (req, res) => res.page('Upload', V.uploadSuspended()) });
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
const checkPw = (pw, stored) => safeEqual(hashPw(pw, stored.split(':')[0]), stored);
const login = (res, user) => res.set('set-cookie', `sid=${encodeURIComponent(sign(user.id))}; Path=/; HttpOnly; SameSite=Lax`);

app.get('/signup', (req, res) => res.page('Sign up', V.authForm('signup')));
app.post('/signup', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.redirect('/signup?msg=Missing+fields');
  if (await db.selectFrom('users').select('id').where('username', '=', username).executeTakeFirst()) return res.redirect('/signup?msg=Username+taken');
  const user = { id: newId('u'), username, created_at: now() };
  await db.transaction().execute(async (tx) => {
    await tx.insertInto('users').values({ ...user, password_hash: hashPw(password) }).execute();
    await ts.enqueueSync(ts.ref('user', user.id), { tx });
  });
  login(res, user).redirect('/');
});
app.get('/login', (req, res) => res.page('Log in', V.authForm('login')));
app.post('/login', async (req, res) => {
  const user = await db.selectFrom('users').selectAll().where('username', '=', req.body.username ?? '').executeTakeFirst();
  if (!user || !checkPw(req.body.password ?? '', user.password_hash)) return res.redirect('/login?msg=Wrong+username+or+password');
  login(res, user).redirect('/');
});
app.post('/logout', (req, res) => res.set('set-cookie', 'sid=; Path=/; Max-Age=0').redirect('/'));

// ------------------------------------------------------------------ pages
app.get('/', async (req, res) => {
  const photos = await photoWithOwner().where('p.status', '=', 'published').where('u.status', '=', 'active').orderBy('p.created_at', 'desc').limit(60).execute();
  await res.page('Feed', V.feed(photos));
});

app.get('/upload', needUser, active, (req, res) => res.page('Upload', V.uploadForm()));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const UPLOAD_MSG = {
  published: 'Photo published.',
  held: 'Your photo is being reviewed and is only visible to you for now.',
  blocked: 'Your photo was not published: it matches an image that is not allowed.',
};
app.post('/upload', needUser, active, upload.single('image'), async (req, res) => {
  const mime = sniffImage(req.file?.buffer);
  if (!mime) return res.redirect('/upload?msg=Please+choose+a+PNG,+JPEG,+GIF+or+WebP+image');
  const id = newId('p');
  const file = `${id}.${extOf(mime)}`;
  media.write(file, req.file.buffer);
  // Unpublished until the gate has looked at it.
  await db
    .insertInto('photos')
    .values({ id, owner_id: req.user.id, file, mime, caption: (req.body.caption ?? '').slice(0, 500), status: 'held', created_at: now(), updated_at: now() })
    .execute();
  // Outside a transaction: the HMA lookup can take seconds, and a SQLite transaction holds the
  // only connection. A hold or block is recorded in a library transaction of its own.
  const gate = await ts.media.check({ bytes: req.file.buffer, ref: photoRef(id), filename: file });
  const status = { allow: 'published', hold: 'held', block: 'blocked' }[gate.verdict];
  // Blocked uploads go to Coop too: its rules add the strike and keep the record.
  await db.transaction().execute(async (tx) => {
    await tx.updateTable('photos').set({ status, gate: JSON.stringify({ ...gate, matches: undefined }), updated_at: now() }).where('id', '=', id).execute();
    await ts.enqueueSync(photoRef(id), { tx });
  });
  res.redirect(`/me?msg=${encodeURIComponent(UPLOAD_MSG[status])}`);
});

app.get('/me', needUser, async (req, res) => {
  const photos = await db.selectFrom('photos').selectAll().where('owner_id', '=', req.user.id).where('status', '!=', 'deleted').orderBy('created_at', 'desc').execute();
  // The decision each photo's owner can appeal, or has appealed.
  const decisions = new Map();
  for (const p of photos) decisions.set(p.id, (await ts.status(photoRef(p.id))).enforcements.find((e) => e.canAppeal || e.appeal));
  await res.page('My photos', V.myPhotos(photos, decisions));
});
app.get('/notifications', needUser, (req, res) => res.page('Notifications', V.notifications()));

function visibleTo(p, user) {
  if (!p) return false;
  if (user && user.id === p.owner_id) return p.status !== 'deleted' && Boolean(p.file);
  return p.status === 'published';
}
app.get('/p/:id', async (req, res) => {
  const p = await photoWithOwner().where('p.id', '=', req.params.id).executeTakeFirst();
  const canSee = visibleTo(p, req.user);
  await res.page('Photo', V.photoPage(p ?? {}, { user: req.user, canSee }), canSee ? 200 : 404);
});
app.get('/p/:id/image', async (req, res) => {
  const p = await getPhoto(req.params.id);
  if (!visibleTo(p, req.user)) return res.status(404).end();
  res.type(p.mime).set('cache-control', 'private, no-store').send(media.read(p.file));
});
app.post('/p/:id/delete', needUser, async (req, res) => {
  const p = await getPhoto(req.params.id);
  if (p && p.owner_id === req.user.id && p.status !== 'deleted') {
    if (p.file) media.delete(p.file);
    await db.transaction().execute(async (tx) => {
      await tx.updateTable('photos').set({ status: 'deleted', file: null, updated_at: now() }).where('id', '=', p.id).execute();
      await ts.enqueueSync(photoRef(p.id), { tx });
    });
  }
  res.redirect('/me?msg=Deleted');
});

// Test introspection: the app's photo row, the gate result, and what Coop sent about it. Off by default.
if (process.env.ENABLE_DEBUG_ROUTES === '1') {
  app.get('/debug/photos/:id', async (req, res) => {
    const p = await getPhoto(req.params.id);
    if (!p) return res.status(404).json({});
    const webhooks = await ts.storage.find('webhook_events', { ref: `photo:${p.id}` }, { orderBy: 'receivedAt' });
    res.json({
      id: p.id,
      status: p.status,
      owner: p.owner_id,
      gate: JSON.parse(p.gate ?? 'null'),
      ledger: await ts.status(photoRef(p.id)),
      // HMA content `bank:` actions added for this photo, also after an appeal reversed them.
      banked: (await ts.storage.find('enforcements', { ref: `photo:${p.id}` })).flatMap((e) => (e.banked ? [{ ...e.banked, reversed: Boolean(e.reversedAt) }] : [])),
      // `rules`: the Coop rules that triggered an action, by name.
      webhooks: webhooks.map(({ kind, outcome, error, body }) => ({ kind, outcome, error, rules: (JSON.parse(body).rules ?? []).map((r) => r.name) })),
    });
  });
}
app.get('/healthz', (req, res) => res.json({ ok: true }));

function sniffImage(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const server = app.listen(PORT, () => console.log(`photos app on ${APP_URL} (Coop org ${ts.state.orgName ?? ts.state.orgId})`));

// Finish in-flight sends to Coop before exiting; claims of sends cut short expire on their own.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close();
    ts.close().finally(() => process.exit(0));
  });
}
