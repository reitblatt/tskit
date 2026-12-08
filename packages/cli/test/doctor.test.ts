import { describe, expect, it } from 'vitest';

import { defineConfig, type OutboxRow } from '@tskit/core';

import { recentMediaUrl } from '../src/cli.js';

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
