import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { classifyPayload, normalizePayload, verifySignature } from '@tskit/core';

import { publicKeyPem, signBody } from './harness.js';

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/coop-payloads.json', import.meta.url), 'utf8'));
const forum = fixtures.forum;
const photos = fixtures.photos;

describe('verifySignature', () => {
  const body = '{"action":{"id":"a"},"item":{"id":"p","typeId":"t"}}';

  it('accepts a body signed with the org key', () => {
    expect(verifySignature(publicKeyPem, Buffer.from(body), signBody(body))).toBe(true);
  });

  it('rejects missing, malformed and mismatched signatures', () => {
    expect(verifySignature(publicKeyPem, Buffer.from(body), undefined)).toBe(false);
    expect(verifySignature(publicKeyPem, Buffer.from(body), '')).toBe(false);
    expect(verifySignature(publicKeyPem, Buffer.from(body), Buffer.from('nope').toString('base64'))).toBe(false);
    expect(verifySignature(publicKeyPem, Buffer.from(`${body} `), signBody(body))).toBe(false);
  });

  it('verifies real deliveries recorded from Coop, byte for byte', () => {
    for (const [name, d] of Object.entries<{ body: string; signature: string }>(forum.deliveries)) {
      expect(verifySignature(forum.publicSigningKey, Buffer.from(d.body), d.signature), name).toBe(true);
      const reserialized = JSON.stringify(JSON.parse(d.body), null, 1);
      expect(verifySignature(forum.publicSigningKey, Buffer.from(reserialized), d.signature), name).toBe(false);
    }
  });
});

describe('classifyPayload', () => {
  it('tells the three Coop shapes apart by their keys', () => {
    const shapes = Object.fromEntries(
      Object.entries<{ body: string }>(forum.deliveries).map(([name, d]) => [name, classifyPayload(JSON.parse(d.body))]),
    );
    expect(shapes).toEqual({
      moderatorRemove: 'action',
      ruleRemove: 'action',
      suspend: 'action',
      warnOnComment: 'action',
      ignore: 'dismiss',
      appealAccept: 'appeal',
      appealReject: 'appeal',
    });
    for (const [name, p] of Object.entries(photos.payloads)) {
      expect(classifyPayload(p), name).toBe(name === 'ignore' ? 'dismiss' : name === 'appealAccept' ? 'appeal' : 'action');
    }
    expect(classifyPayload(null)).toBe('unknown');
    expect(classifyPayload([])).toBe('unknown');
    expect(classifyPayload({ hello: 1 })).toBe('unknown');
  });
});

describe('normalizePayload', () => {
  const ctxFor = (app: { itemTypes: Record<string, string>; actions: Record<string, string> }) => {
    const entityByType = new Map(Object.entries(app.itemTypes).map(([k, v]) => [v, k]));
    const effectByAction = new Map(Object.entries(app.actions).map(([k, v]) => [v, k]));
    return {
      toRef: (item: { id: string; typeId: string }) => {
        const entity = entityByType.get(item.typeId);
        return entity ? { entity, id: item.id } : null;
      },
      effectForAction: (id: string) => effectByAction.get(id),
      eventId: 'evt',
      receivedAt: new Date('2026-12-08T00:00:00Z'),
    };
  };
  const forumEvent = (name: string) => normalizePayload(JSON.parse(forum.deliveries[name].body), ctxFor(forum));
  const photosEvent = (name: string) => normalizePayload(photos.payloads[name], ctxFor(photos));

  it('moderator action: effect from the action id, reporters, policies, reason', () => {
    const e = forumEvent('moderatorRemove')!;
    expect(e).toMatchObject({
      kind: 'action',
      effect: 'remove-content',
      by: 'moderator',
      actor: 'forum-admin@example.com',
      ref: { entity: 'post' },
      creator: { entity: 'user' },
      policies: [{ id: '828b88a6f5b', name: 'Spam' }],
      reason: 'Looks like spam',
      coopActionId: '8a6f5b3fa3b',
    });
    expect(e.reports).toHaveLength(1);
    expect(e.reports![0]!.reporter).toMatchObject({ entity: 'user' });
  });

  it('rule action: by rule, no actor', () => {
    expect(forumEvent('ruleRemove')).toMatchObject({ kind: 'action', by: 'rule', actor: undefined, rules: [{ name: 'Auto-remove crypto giveaway scams' }] });
    expect(photosEvent('ruleHold')).toMatchObject({ by: 'rule', effect: 'hold', ref: { entity: 'photo' } });
  });

  it('strike-threshold action: no actor and no rules, names the content item', () => {
    const e = photosEvent('strikesSuspend')!;
    expect(e).toMatchObject({ by: 'strikes', effect: 'suspendUploader', ref: { entity: 'photo' }, creator: { entity: 'user' }, policies: [] });
  });

  it('prefers custom.tskit.effect over the action id map', () => {
    const body = JSON.parse(forum.deliveries.moderatorRemove.body);
    body.custom.tskit = { effect: 'remove' };
    expect(normalizePayload(body, ctxFor(forum))!.effect).toBe('remove');
  });

  it('ignore callback → dismiss of the item', () => {
    expect(forumEvent('ignore')).toMatchObject({ kind: 'dismiss', by: 'moderator', ref: { entity: 'comment', id: 'c_RA64U-dgU1NN' } });
    expect(photosEvent('ignore')).toMatchObject({ kind: 'dismiss', ref: { entity: 'photo' } });
  });

  it('appeal callback → accept/reject with the appeal id', () => {
    expect(forumEvent('appealAccept')).toMatchObject({ kind: 'appeal', ref: { entity: 'post' }, appeal: { decision: 'accept', by: { entity: 'user' } } });
    expect(forumEvent('appealReject')).toMatchObject({ kind: 'appeal', ref: { entity: 'user' }, appeal: { decision: 'reject' } });
    expect(photosEvent('appealAccept')!.appeal!.id).toBe(photos.payloads.appealAccept.appealId);
  });

  it('returns null for items of unknown types', () => {
    const body = JSON.parse(forum.deliveries.moderatorRemove.body);
    body.item.typeId = 'someone-elses';
    expect(normalizePayload(body, ctxFor(forum))).toBeNull();
  });
});
