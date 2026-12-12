// Sessions: the user id in a signed cookie (@fastify/cookie), loaded into `request.user` on every
// request. Stateless, so the web-only second instance shares them.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import fastifyCookie from '@fastify/cookie';
import fp from 'fastify-plugin';

const COOKIE = { path: '/', httpOnly: true, sameSite: 'lax', signed: true };

export const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
export function checkPassword(pw, stored) {
  const a = Buffer.from(hashPassword(pw, stored.split(':')[0]));
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default fp(
  async function auth(app, { secret }) {
    await app.register(fastifyCookie, { secret });
    app.decorateRequest('user', null);
    app.decorateReply('startSession', function (userId) {
      return this.setCookie('sid', userId, COOKIE);
    });
    app.decorateReply('endSession', function () {
      return this.clearCookie('sid', { path: '/' });
    });

    app.addHook('onRequest', async (request) => {
      const sid = request.cookies.sid && request.unsignCookie(request.cookies.sid);
      if (sid?.valid) request.user = (await app.pg.query('SELECT * FROM users WHERE id = $1', [sid.value])).rows[0] ?? null;
    });

    // Route preHandlers.
    app.decorate('requireUser', async (request, reply) => {
      if (!request.user) return reply.redirect('/login');
    });
    app.decorate('requireActive', async (request, reply) => {
      if (!request.user) return reply.redirect('/login');
      if (!(await app.ts.isActive(app.ts.ref('user', request.user.id)))) return reply.page('Suspended', '<p>Your account is suspended.</p>', 403);
    });
  },
  { name: 'auth', dependencies: ['db', 'trust-safety'] },
);
