// The app's pages and forms (examples/shared/SPEC.md section 4).
import { extOf, GATE_STATUS, newId, now, POST_CREATED, sniffImage, validSignup } from '@tskit-examples/shared/app';
import { debugItem } from '@tskit-examples/shared/debug';

import { checkPassword, hashPassword } from './auth.js';
import * as V from './views.js';

/** `path` with `?flash=` (or `&flash=`) for the layout to show. */
export const withFlash = (path, flash) => `${path}${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}`;

/** A form field's text; repeated fields (arrays) and missing ones are undefined. */
const field = (request, name) => (typeof request.body?.[name] === 'string' ? request.body[name] : undefined);

export default async function routes(app, { media, signer, debugRoutes }) {
  const { ts, pg, transact, syncToCoop } = app;
  const userRef = (id) => ts.ref('user', id);
  const postRef = (id) => ts.ref('post', id);
  const one = async (sql, params) => (await pg.query(sql, params)).rows[0];
  const all = async (sql, params) => (await pg.query(sql, params)).rows;
  const signedIn = { preHandler: app.requireUser };
  const active = { preHandler: app.requireActive };
  const isActive = async (user) => Boolean(user && (await ts.isActive(userRef(user.id))));
  const notFound = (reply, body = '<p>Not found.</p>') => reply.page('Not found', body, 404);

  app.get('/healthz', async () => ({ ok: true }));

  // Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire.
  app.get('/media/:file', async (request, reply) => {
    const id = signer.verifyRequest(request.params.file, request.query);
    if (!id) return reply.code(403).send();
    const p = await one('SELECT image_file, image_mime FROM posts WHERE id = $1', [id]);
    if (!p?.image_file) return reply.code(404).send();
    return reply.type(p.image_mime).header('cache-control', 'private, no-store').send(media.read(p.image_file));
  });

  // ---------------------------------------------------------------- accounts
  app.get('/signup', (request, reply) => reply.page('Sign up', V.authForm({ mode: 'signup' })));
  app.post('/signup', async (request, reply) => {
    const [username, password, bio = ''] = ['username', 'password', 'bio'].map((n) => field(request, n));
    if (!validSignup(username, password)) return reply.page('Sign up', V.authForm({ mode: 'signup', error: 'Invalid username or password' }), 400);
    if (await one('SELECT 1 FROM users WHERE username = $1', [username])) return reply.page('Sign up', V.authForm({ mode: 'signup', error: 'Username taken' }), 409);
    const id = newId('u');
    await transact(async (tx) => {
      await tx.query('INSERT INTO users (id, username, password_hash, bio, created_at) VALUES ($1, $2, $3, $4, $5)', [id, username, hashPassword(password), bio.slice(0, 200), now()]);
      await syncToCoop(tx, userRef(id));
    });
    return reply.startSession(id).redirect('/');
  });
  app.get('/login', (request, reply) => reply.page('Log in', V.authForm({ mode: 'login' })));
  app.post('/login', async (request, reply) => {
    const [username = '', password = ''] = ['username', 'password'].map((n) => field(request, n));
    const user = await one('SELECT id, password_hash FROM users WHERE username = $1', [username]);
    if (!user || !checkPassword(password, user.password_hash)) return reply.page('Log in', V.authForm({ mode: 'login', error: 'Wrong username or password' }), 401);
    return reply.startSession(user.id).redirect('/');
  });
  app.post('/logout', (request, reply) => reply.endSession().redirect('/'));

  // ---------------------------------------------------------------- posts
  const POSTS = 'SELECT posts.*, users.username FROM posts JOIN users ON users.id = posts.author_id';
  const getPost = (id) => one(`${POSTS} WHERE posts.id = $1`, [id]);
  /** Readers see published posts and placeholders for removed and deleted ones; authors also see their held and blocked posts. */
  const visible = (post, user) => Boolean(post) && (post.author_id === user?.id || !['held', 'blocked'].includes(post.status));
  /** The page title: placeholders (deleted, or removed for anyone but the author) don't reveal the post's title. */
  const postTitle = (post, user) =>
    post.status === 'deleted' ? 'Post deleted' : post.status === 'removed' && post.author_id !== user?.id ? 'Post removed' : post.title;

  app.get('/', async (request, reply) => {
    const posts = await all(`${POSTS} WHERE posts.status = 'published' ORDER BY posts.created_at DESC LIMIT 50`);
    return reply.page('Home', V.home({ user: request.user, active: await isActive(request.user), posts }));
  });

  // Every new, edited or deleted post, comment and user is queued for Coop (syncToCoop) in the same
  // transaction as the write, so Coop's rules see it and moderators see the latest version.
  app.post('/posts', active, async (request, reply) => {
    const fields = {};
    let bytes = null;
    for await (const part of request.parts()) {
      if (part.type === 'field') fields[part.fieldname] = part.value;
      else if (part.fieldname === 'image') bytes = (await part.toBuffer()) || null;
      else await part.toBuffer();
    }
    const title = fields.title?.trim();
    const body = fields.body?.trim();
    if (!title || !body) return reply.redirect(withFlash('/', 'Title and body are required'));
    if (!bytes?.length) bytes = null;
    const mime = bytes && sniffImage(bytes);
    if (bytes && !mime) return reply.redirect(withFlash('/', 'Images must be PNG, JPEG, GIF or WebP'));
    const id = newId('p');
    const insert = (q, status, file = null) =>
      q.query('INSERT INTO posts (id, author_id, title, body, image_file, image_mime, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [
        id,
        request.user.id,
        title,
        body,
        file,
        file && mime,
        status,
        now(),
      ]);

    if (!bytes) {
      await transact(async (tx) => {
        await insert(tx, 'published');
        await syncToCoop(tx, postRef(id));
      });
      return reply.redirect(withFlash(`/posts/${id}`, POST_CREATED.published));
    }
    const file = `${id}.${extOf(mime)}`;
    media.write(file, bytes);
    // Unpublished until the upload gate has looked at it; the gate needs the post to load.
    await insert(pg, 'held', file);
    // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
    // author notified) by the library.
    const gate = await ts.media.check({ bytes, ref: postRef(id), filename: file });
    const status = GATE_STATUS[gate.verdict];
    // Blocked posts go to Coop too: its rules add the strike and keep the record.
    await transact(async (tx) => {
      await tx.query('UPDATE posts SET status = $2, gate = $3 WHERE id = $1', [id, status, JSON.stringify({ ...gate, matches: undefined })]);
      await syncToCoop(tx, postRef(id));
    });
    return reply.redirect(withFlash(`/posts/${id}`, POST_CREATED[status]));
  });

  app.get('/posts/:id', async (request, reply) => {
    const post = await getPost(request.params.id);
    if (!visible(post, request.user)) return notFound(reply, V.notAvailable());
    const comments = await all('SELECT comments.*, users.username FROM comments JOIN users ON users.id = comments.author_id WHERE post_id = $1 ORDER BY comments.created_at', [post.id]);
    return reply.page(postTitle(post, request.user), V.postPage({ user: request.user, active: await isActive(request.user), post, comments }));
  });

  app.get('/posts/:id/image', async (request, reply) => {
    const post = await getPost(request.params.id);
    const canSee = post?.image_file && (post.status === 'published' || (post.author_id === request.user?.id && post.status !== 'deleted'));
    if (!canSee) return reply.code(404).send();
    return reply.type(post.image_mime).header('cache-control', 'private, no-store').send(media.read(post.image_file));
  });

  // Only published posts can be edited: an author could otherwise swap in worse content after review.
  const editable = (post, user) => post && post.author_id === user.id && post.status === 'published';
  app.get('/posts/:id/edit', active, async (request, reply) => {
    const post = await getPost(request.params.id);
    if (!editable(post, request.user)) return notFound(reply);
    return reply.page('Edit', V.editPostForm({ post }));
  });
  app.post('/posts/:id/edit', active, async (request, reply) => {
    const post = await getPost(request.params.id);
    const title = field(request, 'title')?.trim();
    const body = field(request, 'body')?.trim();
    if (!editable(post, request.user)) return notFound(reply);
    if (!title || !body) return reply.redirect(withFlash(`/posts/${post.id}/edit`, 'Title and body are required'));
    await transact(async (tx) => {
      await tx.query("UPDATE posts SET title = $2, body = $3, edited_at = $4 WHERE id = $1 AND status = 'published'", [post.id, title, body, now()]);
      await syncToCoop(tx, postRef(post.id));
    });
    return reply.redirect(`/posts/${post.id}`);
  });
  app.post('/posts/:id/delete', signedIn, async (request, reply) => {
    const post = await getPost(request.params.id);
    if (!post || post.author_id !== request.user.id) return notFound(reply);
    if (post.status !== 'deleted') {
      await transact(async (tx) => {
        await tx.query("UPDATE posts SET status = 'deleted', image_file = NULL WHERE id = $1", [post.id]);
        await syncToCoop(tx, postRef(post.id));
      });
      if (post.image_file) media.delete(post.image_file);
    }
    return reply.redirect(withFlash('/me', 'Post deleted'));
  });

  // ---------------------------------------------------------------- comments
  app.post('/posts/:id/comments', active, async (request, reply) => {
    const post = await getPost(request.params.id);
    if (!post || post.status !== 'published') return notFound(reply);
    const body = field(request, 'body')?.trim();
    if (!body) return reply.redirect(withFlash(`/posts/${post.id}`, 'Comment is empty'));
    const id = newId('c');
    await transact(async (tx) => {
      await tx.query("INSERT INTO comments (id, post_id, author_id, body, status, created_at) VALUES ($1, $2, $3, $4, 'published', $5)", [id, post.id, request.user.id, body, now()]);
      await syncToCoop(tx, ts.ref('comment', id));
    });
    return reply.redirect(`/posts/${post.id}#${id}`);
  });
  app.post('/comments/:id/delete', signedIn, async (request, reply) => {
    const c = await one('SELECT * FROM comments WHERE id = $1', [request.params.id]);
    if (!c || c.author_id !== request.user.id) return notFound(reply);
    await transact(async (tx) => {
      await tx.query("UPDATE comments SET status = 'deleted' WHERE id = $1 AND status <> 'deleted'", [c.id]);
      await syncToCoop(tx, ts.ref('comment', c.id));
    });
    return reply.redirect(withFlash(`/posts/${c.post_id}`, 'Comment deleted'));
  });

  // ---------------------------------------------------------------- people
  app.get('/users/:username', async (request, reply) => {
    const profileUser = await one('SELECT * FROM users WHERE username = $1', [request.params.username]);
    if (!profileUser) return notFound(reply, '<p>No such user.</p>');
    const posts = await all(`${POSTS} WHERE author_id = $1 AND posts.status = 'published' ORDER BY posts.created_at DESC`, [profileUser.id]);
    return reply.page(`@${profileUser.username}`, V.profile({ user: request.user, profileUser, posts }));
  });

  app.get('/me', signedIn, async (request, reply) => {
    const posts = await all("SELECT * FROM posts WHERE author_id = $1 AND status <> 'deleted' ORDER BY created_at DESC", [request.user.id]);
    // The decision on each post its author can appeal, or has appealed.
    const decisions = new Map();
    for (const p of posts) decisions.set(p.id, (await ts.status(postRef(p.id))).enforcements.find((e) => e.canAppeal || e.appeal));
    return reply.page('My posts', V.myPosts({ posts, decisions }));
  });

  // Reports, notifications and appeals are @tskit/ui elements talking to /tskit/api.
  app.get('/reports', signedIn, (request, reply) => reply.page('My reports', V.myReports()));
  app.get('/notifications', signedIn, (request, reply) => reply.page('Notifications', V.notificationsPage()));
  app.get('/account', signedIn, (request, reply) => reply.page('Account', V.accountPage()));

  // Introspection for the E2E suite (async Coop round trips). Off by default.
  if (debugRoutes) {
    const rows = {
      post: async (id) => {
        const p = await one('SELECT status, author_id, gate FROM posts WHERE id = $1', [id]);
        return p && { status: p.status, owner: p.author_id, gate: p.gate };
      },
      comment: async (id) => {
        const c = await one('SELECT status, author_id FROM comments WHERE id = $1', [id]);
        return c && { status: c.status, owner: c.author_id };
      },
      user: async (id) => {
        const u = await one('SELECT id, suspended_at FROM users WHERE id = $1', [id]);
        return u && { status: u.suspended_at ? 'suspended' : 'active', owner: u.id };
      },
    };
    app.get('/_debug/items/:entity/:id', async (request, reply) => {
      const { entity, id } = request.params;
      const row = Object.hasOwn(rows, entity) ? await rows[entity](id) : undefined;
      if (!row) return reply.code(404).send({ error: 'Not found' });
      return debugItem(ts, ts.ref(entity, id), row);
    });
  }
}
