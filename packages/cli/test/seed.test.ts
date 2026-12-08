import { describe, expect, it } from 'vitest';

import { defineConfig, type TrustSafetyState } from '@tskit/core';

import { seedBanks } from '../src/seed.js';

const config = defineConfig({
  coop: { url: 'http://coop.test' },
  hma: { url: 'http://hma.test' },
  webhookUrl: 'http://app.test/tskit/webhook',
  entities: { user: { kind: 'user', fields: { name: 'string' } } },
  policies: {},
  actions: {},
  banks: {
    knownBad: { name: 'Known bad', seed: [{ id: 'kb/1', bytes: () => Buffer.from('kb1') }, { id: 'kb/2', bytes: () => Buffer.from('kb2') }] },
    empty: { name: 'Empty' },
  },
});

const freshState = (): TrustSafetyState => ({
  coopUrl: '', orgId: 'o', webhookUrl: '', publicSigningKey: '', syncedAt: '', itemTypes: {}, policies: {}, actions: {}, queues: {}, rules: {},
  banks: { knownBad: { id: '1', name: 'Known bad', hmaName: 'KB' }, empty: { id: '2', name: 'Empty', hmaName: 'EMPTY' } },
});

/** HMA that already holds kb1 (as content 7) and indexes additions immediately. */
function fakeHma() {
  const content = new Map<string, number>([['KB:kb1', 7]]);
  const calls: string[] = [];
  return {
    calls,
    hma: {
      lookup: async (bytes: Uint8Array, banks: string[]) => {
        calls.push(`lookup ${Buffer.from(bytes)} ${banks}`);
        const hits = banks.filter((b) => content.has(`${b}:${Buffer.from(bytes)}`)).map((b) => ({ signalType: 'pdq', bank: b, bank_content_id: content.get(`${b}:${Buffer.from(bytes)}`), distance: 0 }));
        return { matchedBanks: hits.map((h) => h.bank), matches: hits };
      },
      addContent: async (bank: string, bytes: Uint8Array, meta: { content_id?: string } = {}) => {
        calls.push(`add ${bank} ${Buffer.from(bytes)} ${meta.content_id}`);
        content.set(`${bank}:${Buffer.from(bytes)}`, 100 + content.size);
        return { id: 100 + content.size - 1 };
      },
    },
  };
}

describe('seedBanks', () => {
  it('adopts seeds HMA already has, adds the rest once, and records both', async () => {
    const { hma, calls } = fakeHma();
    const state = freshState();
    const log: string[] = [];
    await seedBanks({ config, state, hma, apply: true, waitIndex: true, log: (l) => log.push(l), sleep: async () => {} });
    expect(state.seeded).toEqual({ 'KB:kb/1': 7, 'KB:kb/2': 101 });
    expect(calls.filter((c) => c.startsWith('add'))).toEqual(['add KB kb2 seed:kb/2']);
    expect(log[0]).toBe('= seed kb/1 already in Known bad: adopted');

    calls.length = 0;
    await seedBanks({ config, state, hma, apply: true, waitIndex: false, log: () => {} });
    expect(calls).toEqual([]);
  });

  it('only reports what it would do without --yes', async () => {
    const { hma, calls } = fakeHma();
    const state = freshState();
    const log: string[] = [];
    await seedBanks({ config, state, hma, apply: false, waitIndex: true, log: (l) => log.push(l) });
    expect(state.seeded).toEqual({});
    expect(calls.some((c) => c.startsWith('add'))).toBe(false);
    expect(log).toEqual(['= seed kb/1 already in Known bad', '+ seed bank Known bad with kb/2']);
  });
});
