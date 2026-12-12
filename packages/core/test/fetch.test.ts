// createFetchHandler: tskit's webhook and JSON API on Fetch-standard Request/Response.
import { afterAll, describe, expect, it, vi } from 'vitest';

import { type AnyTrustSafety, createFetchHandler, type HttpRequest } from '@tskit/core';

import { actionBody, makeApp, signBody } from './harness.js';

/** A stand-in for `ts` that records what the handler passes on. */
function stub() {
  const webhooks: { rawBody: Uint8Array; signature?: string | null; deliveryId?: string | null }[] = [];
  const requests: HttpRequest[] = [];
  const ts = {
    handleWebhook: vi.fn(async (input: (typeof webhooks)[number]) => {
      webhooks.push(input);
      return { status: 200, body: { ok: true } };
    }),
    http: {
      handle: vi.fn(async (req: HttpRequest) => {
        requests.push(req);
        return { status: 200, body: { echo: req.body ?? null } };
      }),
    },
  };
  return { ts: ts as unknown as AnyTrustSafety, raw: ts, webhooks, requests };
}

const URL_BASE = 'http://app.test';
const post = (path: string, body: string | Uint8Array | ReadableStream<Uint8Array> | null, headers: Record<string, string> = {}) =>
  new Request(`${URL_BASE}${path}`, { method: 'POST', body, headers, duplex: 'half' } as RequestInit);

/** A chunked body: `chunks` chunks of `size` bytes each (forever when `chunks` is Infinity); `pulled` counts reads. */
function stream(size: number, chunks: number) {
  const state = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (state.pulled >= chunks) return c.close();
      state.pulled++;
      c.enqueue(new Uint8Array(size).fill(0x20));
    },
  });
  return { body, state };
}

describe('createFetchHandler: routing', () => {
  it('answers null for paths outside {basePath}/webhook and {basePath}/api', async () => {
    const { ts } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    for (const path of ['/', '/tskit', '/tskit/ui/elements.js', '/tskit/apis', '/tskit/webhooks', '/other/tskit/api/me', '/tskit/webhook/x']) {
      expect(await handler(new Request(`${URL_BASE}${path}`)), path).toBeNull();
    }
    expect(await handler(new Request(`${URL_BASE}/tskit/api`))).not.toBeNull();
  });

  it('mounts under basePath, with or without a trailing slash', async () => {
    const { ts, requests } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null, basePath: '/mod/' });
    expect(await handler(new Request(`${URL_BASE}/tskit/api/me`))).toBeNull();
    expect((await handler(new Request(`${URL_BASE}/mod/api/me`)))!.status).toBe(200);
    expect(requests[0]!.path).toBe('/me');
  });

  it('tolerates a trailing slash on the webhook and the API root', async () => {
    const { ts, webhooks, requests } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    expect((await handler(post('/tskit/webhook/', '{}')))!.status).toBe(200);
    expect(webhooks).toHaveLength(1);
    expect((await handler(new Request(`${URL_BASE}/tskit/api/me/`)))!.status).toBe(200);
    expect(requests[0]!.path).toBe('/me/');
  });

  it('normalizes basePath and rejects one no request path can match', async () => {
    const { ts, requests } = stub();
    for (const basePath of ['mod', '/mod', 'mod/', '//mod//']) {
      expect((await createFetchHandler(ts, { getUser: () => null, basePath })(new Request(`${URL_BASE}/mod/api/me`)))?.status, basePath).toBe(200);
    }
    expect((await createFetchHandler(ts, { getUser: () => null, basePath: '/' })(new Request(`${URL_BASE}/api/me`)))!.status).toBe(200);
    expect((await createFetchHandler(ts, { getUser: () => null, basePath: '/my app/ü' })(new Request(`${URL_BASE}/my app/ü/api/me`)))!.status).toBe(200);
    expect(requests).toHaveLength(6);
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a/./b', '/%2e%2e/b', '/a\\b']) {
      expect(() => createFetchHandler(ts, { getUser: () => null, basePath }), basePath).toThrow(/basePath/);
    }
  });

  it('refuses other methods on the webhook', async () => {
    const { ts, raw } = stub();
    const res = (await createFetchHandler(ts, { getUser: () => null })(new Request(`${URL_BASE}/tskit/webhook`)))!;
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(raw.handleWebhook).not.toHaveBeenCalled();
  });
});

describe('createFetchHandler: webhook', () => {
  const { ts, webhooks } = stub();
  const handler = createFetchHandler(ts, { getUser: () => null });

  it('passes the exact bytes and both headers through', async () => {
    // A BOM and bytes that aren't UTF-8: the signature covers the bytes, so nothing may decode them.
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0xff, 0xfe, 0x80, 0x0a]);
    const res = (await handler(post('/tskit/webhook', bytes, { 'coop-signature': 'sig', 'coop-delivery-id': 'd-1' })))!;
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ ok: true });
    expect(webhooks.at(-1)).toEqual({ rawBody: bytes, signature: 'sig', deliveryId: 'd-1' });
  });

  it('passes a chunked body joined in order', async () => {
    const { body } = stream(1000, 5);
    await handler(post('/tskit/webhook', body));
    expect(webhooks.at(-1)!.rawBody).toEqual(new Uint8Array(5000).fill(0x20));
    expect(webhooks.at(-1)!.signature).toBeNull();
  });

  it('413 past 1 MB by content-length, without reading the body', async () => {
    const { body, state } = stream(1024, Infinity);
    const n = webhooks.length;
    const res = (await handler(post('/tskit/webhook', body, { 'content-length': String(1024 * 1024 + 1) })))!;
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Payload too large' });
    expect(state.pulled).toBeLessThanOrEqual(1);
    expect(webhooks.length).toBe(n);
  });

  it('413 once a chunked body passes 1 MB: stops reading and releases the stream', async () => {
    const { body, state } = stream(64 * 1024, Infinity);
    const req = post('/tskit/webhook', body);
    const res = (await handler(req))!;
    expect(res.status).toBe(413);
    expect(state.pulled).toBeLessThan(20);
    expect(req.body!.locked).toBe(false);
  });

  it('accepts exactly 1 MB', async () => {
    const { body } = stream(1024 * 1024, 1);
    expect((await handler(post('/tskit/webhook', body)))!.status).toBe(200);
  });
});

describe('createFetchHandler: API', () => {
  it('passes method, the undecoded path, query, JSON body and user', async () => {
    const { ts, requests } = stub();
    const getUser = vi.fn((req: Request, ctx: { session: string }) => (req.headers.get('x-user') ? { id: `${ctx.session}:${req.headers.get('x-user')}` } : null));
    const handler = createFetchHandler(ts, { getUser });
    const res = (await handler(post('/tskit/api/status/post%3Ap1?limit=5&x=1', '{"a":1}', { 'content-type': 'application/json; charset=utf-8', 'x-user': 'u1' }), { session: 's' }))!;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ echo: { a: 1 } });
    expect(requests[0]).toEqual({
      method: 'POST',
      path: '/status/post%3Ap1',
      query: { limit: '5', x: '1' },
      body: { a: 1 },
      user: { id: 's:u1' },
      contentType: 'application/json; charset=utf-8',
    });
    await handler(new Request(`${URL_BASE}/tskit/api/`), { session: 's' });
    expect(requests[1]).toMatchObject({ method: 'GET', path: '/', body: undefined, user: null, contentType: null });
  });

  it('415 for a body that may not be JSON, unread and without calling the API', async () => {
    const { ts, raw } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    const refused: Request[] = [];
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', 'application/ld+json']) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        refused.push(new Request(`${URL_BASE}/tskit/api/me/notifications/read`, { method, body: '{"a":1}', headers: { 'content-type': type } }));
      }
    }
    // A body without a content type: a cross-site no-cors fetch of an untyped Blob.
    refused.push(post('/tskit/api/me/notifications/read', null, { 'content-length': '7' }));
    refused.push(post('/tskit/api/me/notifications/read', null, { 'transfer-encoding': 'chunked' }));
    // No body and no content type: `fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'include' })`
    // or `navigator.sendBeacon(url)`, neither of which needs a preflight.
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) refused.push(new Request(`${URL_BASE}/tskit/api/me/notifications/read`, { method }));
    refused.push(post('/tskit/api/me/notifications/read', null, { 'content-length': '0' }));
    // What `navigator.sendBeacon(url, data)` sends for a string, URLSearchParams and an untyped Blob.
    refused.push(post('/tskit/api/me/notifications/read', '{}', { 'content-type': 'text/plain;charset=UTF-8' }));
    refused.push(post('/tskit/api/me/notifications/read', 'a=1', { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' }));
    refused.push(post('/tskit/api/me/notifications/read', new Uint8Array([0x7b, 0x7d])));
    for (const req of refused) {
      const res = (await handler(req))!;
      expect(res.status, `${req.method} ${req.headers.get('content-type')}`).toBe(415);
      expect(await res.json()).toEqual({ error: 'Send JSON: Content-Type application/json' });
      expect(req.bodyUsed).toBe(false);
    }
    expect(raw.http.handle).not.toHaveBeenCalled();
  });

  it('takes JSON-typed requests without a body, and ignores the content type of GET and HEAD', async () => {
    const { ts, requests } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    for (const req of [
      post('/tskit/api/me/notifications/read', null, { 'content-type': 'application/json' }),
      post('/tskit/api/me/notifications/read', null, { 'content-type': 'application/json', 'content-length': '0' }),
      new Request(`${URL_BASE}/tskit/api/me`, { headers: { 'content-type': 'text/plain' } }),
      new Request(`${URL_BASE}/tskit/api/me`, { method: 'HEAD', headers: { 'content-type': 'text/plain' } }),
    ]) {
      expect((await handler(req))!.status, req.method).toBe(200);
    }
    expect(requests.map((r) => r.body)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('415 for JSON in a charset express.json() refuses, with its message', async () => {
    const { ts, raw } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    for (const [type, charset] of [
      ['application/json; charset=iso-8859-1', 'ISO-8859-1'],
      ['application/json;charset="latin1"', 'LATIN1'],
      ['application/json; charset=nope', 'NOPE'],
      // express.json() takes only utf-* labels, so not TextDecoder's other names for UTF-8.
      ['Application/JSON; charset=utf8', 'UTF8'],
      ['application/json; charset=unicode-1-1-utf-8', 'UNICODE-1-1-UTF-8'],
      // utf-* that TextDecoder can't decode.
      ['application/json; charset=utf-32', 'UTF-32'],
      ['application/json; charset=utf-7', 'UTF-7'],
    ]) {
      const req = post('/tskit/api/reports', '{"a":1}', { 'content-type': type! });
      const res = (await handler(req))!;
      expect(res.status, type).toBe(415);
      expect(await res.json()).toEqual({ error: `unsupported charset "${charset}"` });
      expect(req.bodyUsed).toBe(false);
    }
    expect(raw.http.handle).not.toHaveBeenCalled();
  });

  it('takes JSON in any utf-* charset TextDecoder supports, as express.json() does', async () => {
    const { ts, requests } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    const json = '{"a":"é😀"}';
    const utf16 = (bigEndian: boolean, bom: boolean) => {
      const text = `${bom ? '\ufeff' : ''}${json}`;
      const view = new DataView(new ArrayBuffer(text.length * 2));
      for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), !bigEndian);
      return new Uint8Array(view.buffer);
    };
    const utf8 = new TextEncoder().encode(json);
    const cases: [string, Uint8Array | string][] = [
      ['application/json; charset=UTF-8', json],
      ['application/json;charset="utf-8"', json],
      ['application/json; foo=bar', json],
      // As express.json(): an empty or valueless charset is the default, and the first one counts.
      ['application/json; charset=', json],
      ['application/json; charset=""', json],
      ['application/json; charset', json],
      ['application/json; charset=utf-8; charset=latin1', json],
      ['application/json', new Uint8Array([0xef, 0xbb, 0xbf, ...utf8])],
      ['application/json; charset=utf-16le', utf16(false, false)],
      ['application/json; charset=UTF-16LE', utf16(false, true)],
      ['application/json; charset=utf-16be', utf16(true, false)],
      ['application/json; charset=utf-16be', utf16(true, true)],
      ['application/json; charset=utf-16', utf16(false, true)],
      ['application/json; charset=utf-16', utf16(true, true)],
      ['application/json; charset=utf-16', utf16(false, false)],
      ['application/json; charset=utf-16', utf16(true, false)],
    ];
    for (const [type, body] of cases) expect((await handler(post('/tskit/api/reports', body, { 'content-type': type })))!.status, type).toBe(200);
    expect(requests.map((r) => r.body)).toEqual(cases.map(() => ({ a: 'é😀' })));
  });

  it('400 for UTF-16 with an unpaired surrogate', async () => {
    const { ts, raw } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    const res = (await handler(post('/tskit/api/reports', new Uint8Array([0x7b, 0, 0x00, 0xd8, 0x7d, 0]), { 'content-type': 'application/json; charset=utf-16le' })))!;
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(raw.http.handle).not.toHaveBeenCalled();
  });

  it('400 for a top-level JSON primitive, as express.json() in strict mode', async () => {
    const { ts, raw, requests } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    for (const body of ['"x"', '5', 'true', 'null', ' null ']) {
      const res = (await handler(post('/tskit/api/reports', body, { 'content-type': 'application/json' })))!;
      expect(res.status, body).toBe(400);
      expect(await res.json()).toEqual({ error: 'JSON body must be an object or array' });
    }
    expect(raw.http.handle).not.toHaveBeenCalled();
    expect((await handler(post('/tskit/api/reports', '[1]', { 'content-type': 'application/json' })))!.status).toBe(200);
    expect(requests[0]!.body).toEqual([1]);
  });

  it('an empty JSON body is no body', async () => {
    const { ts, requests } = stub();
    await createFetchHandler(ts, { getUser: () => null })(post('/tskit/api/me/notifications/read', '', { 'content-type': 'application/json' }));
    expect(requests[0]!.body).toBeUndefined();
  });

  it('400 on invalid JSON or invalid UTF-8, without calling the API', async () => {
    const { ts, raw } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    for (const body of ['{"a":', 'nope', new Uint8Array([0x22, 0xff, 0x22])]) {
      const res = (await handler(post('/tskit/api/reports', body, { 'content-type': 'application/json' })))!;
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    }
    expect(raw.http.handle).not.toHaveBeenCalled();
  });

  it('413 past 64 kB, by content-length or while a chunked body streams', async () => {
    const { ts, raw } = stub();
    const handler = createFetchHandler(ts, { getUser: () => null });
    const declared = stream(1024, Infinity);
    const byLength = (await handler(post('/tskit/api/reports', declared.body, { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) })))!;
    expect(byLength.status).toBe(413);
    expect(declared.state.pulled).toBeLessThanOrEqual(1);
    const chunked = stream(1024, Infinity);
    const req = post('/tskit/api/reports', chunked.body, { 'content-type': 'application/json' });
    expect((await handler(req))!.status).toBe(413);
    expect(chunked.state.pulled).toBeLessThan(70);
    expect(req.body!.locked).toBe(false);
    expect(raw.http.handle).not.toHaveBeenCalled();
  });

  it('accepts exactly 64 kB of JSON', async () => {
    const { ts, requests } = stub();
    const text = JSON.stringify({ details: 'x'.repeat(64 * 1024 - 14) });
    expect(text.length).toBe(64 * 1024);
    expect((await createFetchHandler(ts, { getUser: () => null })(post('/tskit/api/reports', text, { 'content-type': 'application/json' })))!.status).toBe(200);
    expect((requests[0]!.body as { details: string }).details.length).toBe(64 * 1024 - 14);
  });
});

describe('createFetchHandler: errors', () => {
  it('answers 500 without details when the API, the webhook or getUser throws', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { ts, raw } = stub();
      raw.http.handle.mockRejectedValueOnce(new Error('db password is hunter2'));
      raw.handleWebhook.mockRejectedValueOnce(new Error('db password is hunter2'));
      let failUser = false;
      const handler = createFetchHandler(ts, {
        getUser: () => {
          if (failUser) throw new Error('session store down: hunter2');
          return null;
        },
      });
      const responses = [await handler(new Request(`${URL_BASE}/tskit/api/me`)), await handler(post('/tskit/webhook', '{}'))];
      failUser = true;
      responses.push(await handler(new Request(`${URL_BASE}/tskit/api/me`)));
      for (const res of responses) {
        expect(res!.status).toBe(500);
        const text = await res!.text();
        expect(text).toBe('{"error":"Something went wrong"}');
      }
      expect(log).toHaveBeenCalledTimes(3);
    } finally {
      log.mockRestore();
    }
  });
});

describe('createFetchHandler: unreadable bodies', () => {
  /** A body that sends one chunk, then fails, as when the client goes away mid-upload. */
  const failing = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"a":'));
      },
      pull(c) {
        c.error(new Error('aborted'));
      },
    });

  it('400 without logging an error when the body stream fails mid-read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { ts, raw } = stub();
      const handler = createFetchHandler(ts, { getUser: () => null });
      for (const req of [post('/tskit/webhook', failing()), post('/tskit/api/reports', failing(), { 'content-type': 'application/json' })]) {
        const res = (await handler(req))!;
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Request body could not be read' });
      }
      expect(raw.handleWebhook).not.toHaveBeenCalled();
      expect(raw.http.handle).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('500 saying so when something read the body first', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { ts, raw } = stub();
      const handler = createFetchHandler(ts, { getUser: () => null });
      const used = [post('/tskit/webhook', '{}'), post('/tskit/api/reports', '{}', { 'content-type': 'application/json' })];
      for (const req of used) await req.text();
      const locked = post('/tskit/webhook', '{}');
      locked.body!.getReader();
      for (const req of [...used, locked]) {
        const res = (await handler(req))!;
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'request body already read: pass createFetchHandler the request before anything reads its body' });
      }
      expect(raw.handleWebhook).not.toHaveBeenCalled();
      expect(raw.http.handle).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

describe('createFetchHandler with a TrustSafety', async () => {
  const app = await makeApp();
  afterAll(() => app.ts.close());
  const handler = createFetchHandler(app.ts, { getUser: (req) => (req.headers.get('x-user') ? { id: req.headers.get('x-user')! } : null) });

  it('verifies webhooks against the raw body and dedupes on Coop-Delivery-Id', async () => {
    const body = actionBody({ effect: 'warn', item: { id: 'p_1', typeId: 'T_post' }, moderator: true });
    expect((await handler(post('/tskit/webhook', body)))!.status).toBe(401);
    expect((await handler(post('/tskit/webhook', body, { 'coop-signature': signBody(`${body}\n`) })))!.status).toBe(401);
    const send = () => handler(post('/tskit/webhook', body, { 'coop-signature': signBody(body), 'coop-delivery-id': 'abc-123' }));
    expect(await (await send())!.json()).toMatchObject({ ok: true, outcome: 'applied warn', eventId: 'abc-123' });
    expect(await (await send())!.json()).toMatchObject({ ok: true, duplicate: true, eventId: 'abc-123' });
  });

  it('serves the API as the signed-in user', async () => {
    expect((await handler(new Request(`${URL_BASE}/tskit/api/me`)))!.status).toBe(401);
    const me = (await handler(new Request(`${URL_BASE}/tskit/api/me`, { headers: { 'x-user': 'u_rep' } })))!;
    expect(await me.json()).toMatchObject({ user: { id: 'u_rep' }, active: true });
    const report = (await handler(post('/tskit/api/reports', JSON.stringify({ target: 'post:p_1', policy: 'spam' }), { 'content-type': 'application/json', 'x-user': 'u_rep' })))!;
    expect(report.status).toBe(201);
    expect(await report.json()).toMatchObject({ report: { target: 'post:p_1', status: 'pending' } });
  });

  it('a cross-site request without a preflight cannot mark notifications read', async () => {
    const user = app.ts.ref(app.ts.userEntity, 'u_csrf');
    await app.ts.notify(user, { kind: 'test', message: 'hello' });
    const unread = async () => ((await (await handler(new Request(`${URL_BASE}/tskit/api/me/notifications`, { headers: { 'x-user': 'u_csrf' } })))!.json()) as { unread: number }).unread;
    expect(await unread()).toBe(1);
    for (const [body, headers] of [
      // A form or a no-cors fetch with a text/plain body.
      ['', { 'content-type': 'text/plain' }],
      // A no-cors fetch without a body, or navigator.sendBeacon(url).
      [null, {}],
      // navigator.sendBeacon(url, '{}').
      ['{}', { 'content-type': 'text/plain;charset=UTF-8' }],
    ] as const) {
      const res = (await handler(post('/tskit/api/me/notifications/read', body, { ...headers, 'x-user': 'u_csrf' })))!;
      expect(res.status, JSON.stringify(headers)).toBe(415);
    }
    expect(await unread()).toBe(1);
    // What <ts-notifications mark-read> sends.
    expect((await handler(post('/tskit/api/me/notifications/read', '{}', { 'content-type': 'application/json', 'x-user': 'u_csrf' })))!.status).toBe(200);
    expect(await unread()).toBe(0);
  });
});
