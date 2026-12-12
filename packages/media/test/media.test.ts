import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTrustSafety, defineConfig, memoryStorage } from '@tskit/core';
import { createMediaSigner, HmaClient, hmaMedia } from '@tskit/media';

import { actionBody, deliver, publicKeyPem } from '../../core/test/harness.js';

/** Stand-in for HMA's HTTP API: images whose bytes start with a bank name match that bank. */
let server: Server;
let hmaUrl = '';
const lookups: string[] = [];
const added: { bank: string; bytes: string; metadata: string }[] = [];
const deleted: string[] = [];
let down = false;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://hma');
    if (down) return res.writeHead(503).end('down');
    const del = req.method === 'DELETE' && url.pathname.match(/^\/c\/bank\/([^/]+)\/content\/(\d+)$/);
    if (del) {
      deleted.push(`${decodeURIComponent(del[1]!)}:${del[2]}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ deleted: 1 }));
    }
    if (url.pathname === '/h/hash') {
      // Like HMA: it fetches the URL itself; 400 with a message when it can't.
      const target = url.searchParams.get('url')!;
      const ok = target.startsWith('http://reachable/');
      res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' });
      // A flat image: fetched and hashed, but PDQ gives nothing usable.
      if (target.startsWith('http://reachable/flat')) return res.end(JSON.stringify({ pdq: '', md5: 'd41d8' }));
      return res.end(JSON.stringify(ok ? { pdq: 'abc' } : { message: `Failed to fetch URL: Connection refused (${target})` }));
    }
    const form = await new Request('http://x', { method: 'POST', body: raw, headers: { 'content-type': req.headers['content-type']! } }).formData();
    const bytes = Buffer.from(await (form.get('photo') as Blob).arrayBuffer()).toString();
    if (url.pathname === '/m/lookup' && bytes.startsWith('FLAT')) {
      // Like HMA when the image's PDQ hash isn't a valid signal (matching.py query_index).
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ message: 'invalid signal: Invalid PDQ hash: quality too low' }));
    }
    if (url.pathname === '/m/lookup') {
      const banks = url.searchParams.get('banks')!.split(',');
      lookups.push(url.searchParams.get('banks')!);
      const hit = banks.find((b) => bytes.startsWith(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ pdq: hit ? { [hit]: [{ bank_content_id: 7, distance: 3 }] } : {} }));
    }
    const m = url.pathname.match(/^\/c\/bank\/([^/]+)\/content$/);
    if (m) {
      added.push({ bank: decodeURIComponent(m[1]!), bytes, metadata: String(form.get('metadata') ?? '') });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: added.length }));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  hmaUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const config = defineConfig({
  coop: { url: 'http://coop.test', apiKey: 'k' },
  hma: { url: 'set-in-test' },
  webhookUrl: 'http://app.test/tskit/webhook',
  entities: {
    user: { kind: 'user', fields: { name: 'string' } },
    photo: { kind: 'content', fields: { image: 'image', owner: 'ref:user' }, roles: { creatorId: 'owner' } },
  },
  policies: { prohibited: { name: 'Prohibited imagery' } },
  actions: {
    remove: { name: 'Remove photo', on: ['photo'], state: 'removed', undo: 'restore' },
    ban: { name: 'Remove and ban', on: ['photo'], bank: 'knownBad', then: 'remove', state: 'removed', undo: 'restore' },
  },
  banks: { knownBad: { name: 'Known bad' }, needsReview: { name: 'Needs review' }, other: { name: 'Other' } },
  media: { gate: { block: ['knownBad'], hold: ['needsReview'], onError: 'hold', release: 'approve' } },
});

async function setup(gate?: typeof config.media) {
  const effects: string[] = [];
  const ts = createTrustSafety({
    config: { ...config, hma: { url: hmaUrl }, media: gate ?? config.media },
    state: {
      coopUrl: '', orgId: 'o', webhookUrl: '', publicSigningKey: publicKeyPem, syncedAt: '',
      itemTypes: { user: 'T_user', photo: 'T_photo' }, policies: { prohibited: 'P1' }, actions: { remove: 'A_remove', ban: 'A_ban' },
      banks: {
        knownBad: { id: '1', name: 'Known bad', hmaName: 'KNOWN_BAD' },
        needsReview: { id: '2', name: 'Needs review', hmaName: 'NEEDS_REVIEW' },
        other: { id: '3', name: 'Other', hmaName: 'OTHER_TENANT' },
      },
      queues: {}, rules: {},
    },
    storage: memoryStorage(),
    coop: { submitItems: async () => ({}), submitReport: async () => ({}), submitAppeal: async () => ({}) },
    delivery: { intervalMs: false },
    log: { info() {}, warn() {}, error() {} },
    load: { user: () => ({ name: 'u' }), photo: (id) => ({ image: `http://app.test/m/${id}.png`, owner: 'u1' }) },
    canReport: () => true,
    effects: {
      remove: (c) => effects.push(`remove ${c.ref.id}`),
      restore: (c) => effects.push(`restore ${c.ref.id}`),
      approve: (c) => effects.push(`approve ${c.ref.id}`),
    },
    media: hmaMedia({ read: (ref) => Buffer.from(`bytes-of-${ref.id}`) }),
  });
  await ts.ready();
  return { ts, effects };
}

describe('media gate', () => {
  it('looks up only the gate banks, never every tenant', async () => {
    const { ts } = await setup();
    lookups.length = 0;
    await ts.media.check({ bytes: Buffer.from('nothing') });
    expect(lookups).toEqual(['KNOWN_BAD,NEEDS_REVIEW']);
    await expect(new HmaClient({ url: hmaUrl }).lookup(Buffer.from('x'), [])).rejects.toThrow(/refusing/);
  });

  it('block wins over hold; no match allows', async () => {
    const { ts } = await setup();
    expect(await ts.media.check({ bytes: Buffer.from('KNOWN_BAD image') })).toMatchObject({ verdict: 'block', banks: ['knownBad'] });
    expect(await ts.media.check({ bytes: Buffer.from('NEEDS_REVIEW image') })).toMatchObject({ verdict: 'hold', banks: ['needsReview'] });
    expect(await ts.media.check({ bytes: Buffer.from('benign') })).toMatchObject({ verdict: 'allow', banks: [] });
    expect((await ts.media.check({ bytes: Buffer.from('OTHER_TENANT image') })).verdict).toBe('allow');
  });

  it('applies onError when HMA fails (default hold, configurable)', async () => {
    down = true;
    try {
      const held = await (await setup()).ts.media.check({ bytes: Buffer.from('x') });
      expect(held).toMatchObject({ verdict: 'hold' });
      expect(held.error).toMatch(/503/);
      const open = await (await setup({ gate: { block: ['knownBad'], onError: 'allow' } })).ts.media.check({ bytes: Buffer.from('x') });
      expect(open.verdict).toBe('allow');
      const closed = await (await setup({ gate: { block: ['knownBad'], onError: 'block' } })).ts.media.check({ bytes: Buffer.from('x') });
      expect(closed.verdict).toBe('block');
    } finally {
      down = false;
    }
  });

  it('allows media with no usable hash (HMA 400 invalid signal): nothing can match it, and it is not an outage', async () => {
    const { ts } = await setup();
    const ref = ts.ref('photo', 'ph_flat');
    const result = await ts.media.check({ bytes: Buffer.from('FLAT grey square'), ref });
    expect(result).toMatchObject({ verdict: 'allow', banks: [], unhashable: true });
    expect(result.error).toBeUndefined();
    expect((await ts.status(ref)).state).toBe('published');
  });

  it('still applies onError to other 4xx answers from HMA', async () => {
    await expect(new HmaClient({ url: hmaUrl }).lookup(Buffer.from('x'), ['KNOWN_BAD'], { filename: 'x' }).then(() => 'ok')).resolves.toBe('ok');
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('Missing multipart/form-data file upload', { status: 400 })) as typeof fetch;
    try {
      expect(await (await setup()).ts.media.check({ bytes: Buffer.from('x') })).toMatchObject({ verdict: 'hold', error: expect.stringMatching(/400/) });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('hashUrl drops empty hashes (fetched, but no usable signal)', async () => {
    expect(await new HmaClient({ url: hmaUrl }).hashUrl('http://reachable/flat.png')).toEqual({ md5: 'd41d8' });
  });

  it('allows without a lookup when no gate is configured', async () => {
    lookups.length = 0;
    expect((await (await setup({})).ts.media.check({ bytes: Buffer.from('KNOWN_BAD') })).verdict).toBe('allow');
    expect(lookups).toEqual([]);
  });

  it('records holds in the ledger until a moderator dismisses them', async () => {
    const { ts, effects } = await setup();
    const ref = ts.ref('photo', 'ph_9');
    await ts.media.check({ bytes: Buffer.from('NEEDS_REVIEW x'), ref });
    expect((await ts.status(ref)).state).toBe('held');
    await deliver(ts as never, JSON.stringify({ id: 'ph_9', typeId: 'T_photo', data: {} }));
    expect((await ts.status(ref)).state).toBe('published');
    expect(effects).toEqual(['approve ph_9']);
  });

  it('tells the owner about a hold or block, once', async () => {
    const { ts } = await setup();
    await ts.media.check({ bytes: Buffer.from('KNOWN_BAD x'), ref: ts.ref('photo', 'ph_7') });
    await ts.media.check({ bytes: Buffer.from('NEEDS_REVIEW x'), ref: ts.ref('photo', 'ph_6') });
    await ts.media.check({ bytes: Buffer.from('benign'), ref: ts.ref('photo', 'ph_5') });
    expect((await ts.inbox(ts.ref('user', 'u1')).list()).map((n) => [n.kind, n.ref, n.message])).toEqual([
      ['gate:hold', 'photo:ph_6', 'We are reviewing your photo; until then only you can see it.'],
      ['gate:block', 'photo:ph_7', 'We did not publish your photo: it matches content that is not allowed.'],
    ]);
    expect((await ts.enforcementsFor(ts.ref('user', 'u1'))).map((e) => [e.ref, e.label, e.canAppeal])).toEqual([
      ['photo:ph_6', 'Held for review on upload', false],
      ['photo:ph_7', 'Blocked on upload', false],
    ]);
  });

  it('a moderator action replaces a gate block', async () => {
    const { ts } = await setup();
    const ref = ts.ref('photo', 'ph_8');
    await ts.media.check({ bytes: Buffer.from('KNOWN_BAD x'), ref });
    expect((await ts.status(ref)).state).toBe('blocked');
    await deliver(ts as never, actionBody({ effect: 'remove', item: { id: 'ph_8', typeId: 'T_photo' }, moderator: true }));
    expect((await ts.status(ref)).state).toBe('removed');
  });
});

describe('bank effects', () => {
  it('ban adds the image to the bank via read(), then removes', async () => {
    const { ts, effects } = await setup();
    added.length = 0;
    const res = await deliver(ts as never, actionBody({ effect: 'ban', item: { id: 'ph_1', typeId: 'T_photo' }, moderator: true }));
    expect(res.body.outcome).toBe('applied ban; banked in knownBad');
    expect(added).toEqual([{ bank: 'KNOWN_BAD', bytes: 'bytes-of-ph_1', metadata: '{"content_id":"photo:ph_1"}' }]);
    expect(effects).toEqual(['remove ph_1']);
  });

  it('an accepted appeal removes the banked image from HMA', async () => {
    const { ts, effects } = await setup();
    added.length = 0;
    deleted.length = 0;
    await deliver(ts as never, actionBody({ effect: 'ban', item: { id: 'ph_3', typeId: 'T_photo' }, moderator: true }));
    const enf = (await ts.enforcementsFor(ts.ref('user', 'u1'))).find((e) => e.ref === 'photo:ph_3')!;
    const appeal = await ts.appeal({ user: ts.ref('user', 'u1'), enforcementId: enf.id, reason: 'mine' });
    const res = await deliver(ts as never, JSON.stringify({ appealDecision: 'ACCEPT', appealId: appeal.id, item: { id: 'ph_3', typeId: 'T_photo' }, custom: {} }));
    expect(res.body.outcome).toBe('appeal accepted; reversed; removed from knownBad');
    expect(deleted).toEqual([`KNOWN_BAD:${added.length}`]);
    expect(effects).toEqual(['remove ph_3', 'restore ph_3']);
  });

  it('a failed add-to-bank answers 500 so Coop retries', async () => {
    const { ts, effects } = await setup();
    down = true;
    try {
      const res = await deliver(ts as never, actionBody({ effect: 'ban', item: { id: 'ph_2', typeId: 'T_photo' }, moderator: true }));
      expect(res.status).toBe(500);
      expect(effects).toEqual([]);
    } finally {
      down = false;
    }
  });
});

describe('media signer', () => {
  const SECRET = 's'.repeat(32);

  it('refuses a missing or short secret', () => {
    for (const secret of [undefined, '', 'dev-only-media-secret']) {
      expect(() => createMediaSigner({ secret: secret as string, baseUrl: 'http://x' })).toThrow(/at least 32 characters/);
    }
  });

  it('signs, verifies and expires URLs', () => {
    let now = 1_000;
    const signer = createMediaSigner({ secret: SECRET, baseUrl: 'http://172.17.0.1:4200/', ttlMs: 60_000, now: () => now });
    const url = new URL(signer.url('ph_1', 'png'));
    expect(url.origin + url.pathname).toBe('http://172.17.0.1:4200/media/ph_1.png');
    const q = Object.fromEntries(url.searchParams);
    expect(signer.verifyRequest('ph_1.png', q)).toBe('ph_1');
    expect(signer.verifyRequest('ph_2.png', q)).toBeNull();
    expect(signer.verify('ph_1', q.exp, `${q.sig}x`)).toBe(false);
    expect(createMediaSigner({ secret: 'o'.repeat(32), baseUrl: 'http://x' }).verify('ph_1', q.exp, q.sig)).toBe(false);
    now += 60_001;
    expect(signer.verifyRequest('ph_1.png', q)).toBeNull();
  });

  it('takes the route-decoded file name: ids with % verify, and a lone % is rejected, not thrown', () => {
    const signer = createMediaSigner({ secret: SECRET, baseUrl: 'http://x' });
    for (const id of ['ph_%41', 'ph 1/%', '100%']) {
      const url = new URL(signer.url(id, 'png'));
      const file = decodeURIComponent(url.pathname.slice('/media/'.length));
      expect(signer.verifyRequest(file, Object.fromEntries(url.searchParams))).toBe(id);
    }
    const q = Object.fromEntries(new URL(signer.url('ph_1', 'png')).searchParams);
    expect(signer.verifyRequest('%', q)).toBeNull();
    expect(signer.verifyRequest('ph_%.png', q)).toBeNull();
  });
});

describe('HmaClient.hashUrl', () => {
  it('returns the hashes HMA computed after fetching the URL itself, or its fetch error', async () => {
    const hma = new HmaClient({ url: hmaUrl });
    expect(await hma.hashUrl('http://reachable/media/p.png?sig=x')).toEqual({ pdq: 'abc' });
    await expect(hma.hashUrl('http://localhost:4200/media/p.png')).rejects.toThrow(/HMA could not hash .*: 400 Failed to fetch URL: Connection refused/);
  });
});
