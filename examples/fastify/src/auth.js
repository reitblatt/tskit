// Sessions: the user id and an expiry in a signed cookie (@fastify/cookie), loaded into
// `request.user` on every request. Stateless, so the web-only second instance shares them, and
// logout can't revoke a copied cookie: the expiry bounds how long one stays valid.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import fastifyCookie from '@fastify/cookie';
import { requireActive } from '@tskit/fastify';
import fp from 'fastify-plugin';

const MAX_AGE = 7 * 24 * 60 * 60;

export const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
export function checkPassword(pw, stored) {
  const a = Buffer.from(hashPassword(pw, stored.split(':')[0]));
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default fp(
  async function auth(app, { secret, secure }) {
    const cookie = { path: '/', httpOnly: true, sameSite: 'lax', secure };
    await app.register(fastifyCookie, { secret });
    app.decorateRequest('user', null);
    app.decorateReply('startSession', function (userId) {
      return this.setCookie('sid', `${userId}.${Math.floor(Date.now() / 1000) + MAX_AGE}`, { ...cookie, signed: true, maxAge: MAX_AGE });
    });
    app.decorateReply('endSession', function () {
      return this.clearCookie('sid', cookie);
    });

    app.addHook('onRequest', async (request) => {
      const sid = request.cookies.sid && request.unsignCookie(request.cookies.sid);
      if (!sid?.valid) return;
      const [id, expires] = sid.value.split('.');
      if (Number(expires) > Date.now() / 1000) request.user = (await app.pg.query('SELECT * FROM users WHERE id = $1', [id])).rows[0] ?? null;
    });

    // Route preHandlers.
    const requireUser = async (request, reply) => {
      if (!request.user) return reply.redirect('/login');
    };
    app.decorate('requireUser', requireUser);
    app.decorate('requireActive', [
      requireUser,
      requireActive(app.ts, { getUser: (request) => request.user, onBlocked: (request, reply) => reply.page('Suspended', '<p>Your account is suspended.</p>', 403) }),
    ]);
  },
  { name: 'auth', dependencies: ['db', 'trust-safety'] },
);
