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
    expect(await ts.http.handle({ method: 'DELETE', path: '/me', user: { id: 'u_rep' } })).toEqual({ status: 404, body: { error: 'Not found' } });
    await deliver(ts, actionBody({ effect: 'remove', item: { id: 'p_1', typeId: 'T_post' }, moderator: true }));
    expect(await get(`/status/${encodeURIComponent('post:p_1')}`, 'u_author')).toMatchObject({ status: 200, body: { state: 'removed', owner: true } });
    expect(await get('/status/%E0%A4%A', 'u_author')).toEqual({ status: 404, body: { error: 'Unknown item' } });
  });

  it('maps library refusals to their status and code', async () => {
    const { ts } = await makeApp();
    const post = (path: string, body: unknown, user = 'u_rep') => ts.http.handle({ method: 'post', path, body, user: { id: user } });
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
      expect((await ts.http.handle({ method: 'POST', path: '/me/notifications/read', user: { id: 'u_rep' } })).status).toBe(404);
    }
  });
});
