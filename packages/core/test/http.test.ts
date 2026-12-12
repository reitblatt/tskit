// ts.http.handle: the JSON API's route table without a framework (design-storage.md §9).
import { describe, expect, it } from 'vitest';

import { actionBody, deliver, makeApp } from './harness.js';

describe('ts.http.handle', () => {
  it('routes by method and path, with the user the adapter passes', async () => {
    const { ts } = await makeApp();
    const get = (path: string, user?: string) => ts.http.handle({ method: 'GET', path, user: user ? { id: user } : null });
    expect(await get('/config')).toMatchObject({ status: 200, body: { policies: [{ key: 'spam', label: 'Spam' }, { key: 'harassment' }] } });
    expect(await get('/me')).toEqual({ status: 401, body: { error: 'Sign in first' } });
    expect(await get('/me/', 'u_rep')).toMatchObject({ status: 200, body: { user: { id: 'u_rep' }, active: true, unread: 0 } });
    expect(await get('/nope', 'u_rep')).toEqual({ status: 404, body: { error: 'Not found' } });
    expect(await ts.http.handle({ method: 'DELETE', path: '/me', user: { id: 'u_rep' }, contentType: 'application/json' })).toEqual({ status: 404, body: { error: 'Not found' } });
    await deliver(ts, actionBody({ effect: 'remove', item: { id: 'p_1', typeId: 'T_post' }, moderator: true }));
    expect(await get(`/status/${encodeURIComponent('post:p_1')}`, 'u_author')).toMatchObject({ status: 200, body: { state: 'removed', owner: true } });
    expect(await get('/status/%E0%A4%A', 'u_author')).toEqual({ status: 404, body: { error: 'Unknown item' } });
  });

  it('maps library refusals to their status and code', async () => {
    const { ts } = await makeApp();
    const post = (path: string, body: unknown, user = 'u_rep') => ts.http.handle({ method: 'post', path, body, user: { id: user }, contentType: 'application/json' });
    expect(await post('/reports', { target: 'post:p_1', policy: 'spam' })).toMatchObject({ status: 201, body: { report: { target: 'post:p_1', status: 'pending' } } });
    expect(await post('/reports', { target: 'post:p_1', policy: 'spam' })).toMatchObject({ status: 409, body: { code: 'duplicate' } });
    expect(await post('/reports', { target: 42 })).toMatchObject({ status: 400, body: { error: 'Unknown report target', code: 'invalid' } });
    expect(await post('/appeals', undefined)).toMatchObject({ status: 404, body: { code: 'not_found' } });
  });

  it('the notification routes answer 404 unless notices go to the inbox', async () => {
    const withInbox = await makeApp();
    expect((await withInbox.ts.http.handle({ method: 'GET', path: '/me/notifications', user: { id: 'u_rep' } })).status).toBe(200);
    for (const notify of [false as const, async () => {}]) {
      const { ts } = await makeApp({ overrides: { notify } });
      expect((await ts.http.handle({ method: 'GET', path: '/me/notifications', user: { id: 'u_rep' } })).status).toBe(404);
      expect((await ts.http.handle({ method: 'POST', path: '/me/notifications/read', user: { id: 'u_rep' }, contentType: 'application/json' })).status).toBe(404);
    }
  });

  it('415 for any method but GET and HEAD not typed JSON in a utf-* charset, before routing or auth', async () => {
    const { ts } = await makeApp();
    const user = ts.ref(ts.userEntity, 'u_csrf');
    await ts.notify(user, { kind: 'test', message: 'hello' });
    const unread = async () => ((await ts.http.handle({ method: 'GET', path: '/me', user: { id: 'u_csrf' } })).body as { unread: number }).unread;
    const send = (contentType: string | null | undefined, method = 'POST', path = '/me/notifications/read', u: string | null = 'u_csrf') =>
      ts.http.handle({ method, path, user: u ? { id: u } : null, body: {}, contentType });
    expect(await unread()).toBe(1);
    for (const [contentType, method] of [
      [undefined, 'POST'],
      [null, 'POST'],
      ['', 'POST'],
      ['text/plain', 'POST'],
      ['text/plain;charset=UTF-8', 'post'],
      ['application/x-www-form-urlencoded', 'POST'],
      ['multipart/form-data; boundary=x', 'POST'],
      ['application/jsonx', 'POST'],
      ['application/ld+json', 'POST'],
      ['text/plain', 'PUT'],
      [undefined, 'DELETE'],
      [undefined, 'PATCH'],
      [undefined, 'OPTIONS'],
    ] as const) {
      expect(await send(contentType, method), `${method} ${contentType}`).toEqual({ status: 415, body: { error: 'Send JSON: Content-Type application/json' } });
    }
    for (const [contentType, charset] of [
      ['application/json; charset=iso-8859-1', 'ISO-8859-1'],
      ['application/json;charset="latin1"', 'LATIN1'],
      ['Application/JSON; charset=utf8', 'UTF8'],
      ['application/json; charset=utf-32', 'UTF-32'],
      ['application/json; charset=utf-7', 'UTF-7'],
    ]) {
      expect(await send(contentType), contentType).toEqual({ status: 415, body: { error: `unsupported charset "${charset}"` } });
    }
    // Before the route table and auth: an unknown path or a signed-out user gets the same 415.
    expect(await send('text/plain', 'POST', '/nope')).toMatchObject({ status: 415 });
    expect(await send('text/plain', 'POST', '/me/notifications/read', null)).toMatchObject({ status: 415 });
    expect(await unread()).toBe(1);
    // GET and HEAD ignore the content type.
    expect((await ts.http.handle({ method: 'GET', path: '/me', user: { id: 'u_csrf' }, contentType: 'text/plain' })).status).toBe(200);
    expect((await ts.http.handle({ method: 'head', path: '/me', user: { id: 'u_csrf' } })).status).not.toBe(415);
    for (const contentType of [
      'application/json',
      'Application/JSON ; charset=UTF-8',
      'application/json;charset="utf-16le"',
      'application/json; charset=utf-16',
      // As express.json(): an empty or valueless charset is the default, and the first one counts.
      'application/json; charset=',
      'application/json; charset=""',
      'application/json; charset',
      'application/json; charset=utf-8; charset=latin1',
      'application/json; foo=bar',
    ]) {
      expect(await send(contentType), contentType).toEqual({ status: 200, body: { ok: true } });
    }
    expect(await unread()).toBe(0);
  });
});
