import { describe, expect, it } from 'vitest';

import { defineConfig, type OutboxRow, type WebhookEventRow } from '@tskit/core';

import { lastFromCoop, recentMediaUrl } from '../src/cli.js';

const config = defineConfig({
  coop: { url: 'http://coop.test' },
  webhookUrl: 'http://app.test/tskit/webhook',
  entities: {
    user: { kind: 'user', fields: { name: 'string' } },
    photo: { kind: 'content', fields: { image: 'image', caption: 'string', link: 'url' } },
  },
  policies: {},
  actions: {},
});

const row = (data: Record<string, unknown>) => ({ payload: { items: [{ id: 'x', typeId: 'T', data }] } }) as unknown as OutboxRow;

describe('doctor: media URL for the HMA check', () => {
  it('takes the newest media field URL the app sent to Coop', () => {
    const rows = [row({ caption: 'https://not.media/x' }), row({ image: 'http://172.18.0.1:4200/media/p2.png?sig=a' }), row({ image: 'http://old/p1.png' })];
    expect(recentMediaUrl(config, rows)).toBe('http://172.18.0.1:4200/media/p2.png?sig=a');
  });

  it('finds none when no media was sent', () => {
    expect(recentMediaUrl(config, [row({ link: 'https://example.com' }), { payload: { reportedItem: {} } } as unknown as OutboxRow])).toBeNull();
  });
});

describe('doctor: did Coop reach the webhook URL', () => {
  const event = (id: string, hash: string, receivedAt: number, deliveryId: string | null = null) => ({ id, hash, receivedAt, deliveryId }) as WebhookEventRow;
  const lookup = (rows: WebhookEventRow[]) => (hash: string) => rows.filter((r) => r.hash === hash);

  it("prefers a delivery with Coop's delivery id over a newer replay", async () => {
    // The newest row is a replay of a pruned delivery: its body's first stored arrival.
    const rows = [event('replay', 'h1', 300), event('coop', 'h2', 200, 'd-1')];
    expect((await lastFromCoop(rows, lookup(rows)))?.id).toBe('coop');
  });

  it('without delivery ids, skips replays of stored bodies', async () => {
    const rows = [event('replay', 'h1', 300), event('other', 'h2', 200), event('original', 'h1', 100)];
    expect((await lastFromCoop(rows, lookup(rows)))?.id).toBe('other');
  });
});
