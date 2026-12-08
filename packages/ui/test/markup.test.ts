import { describe, expect, it } from 'vitest';

import { notificationList } from '@tskit/ui';

describe('notificationList', () => {
  it('marks each item with its kind and the item it is about', () => {
    const html = notificationList([
      { id: 'n1', kind: 'gate:block', message: 'We did not publish <b>it</b>', link: null, ref: 'photo:p_1', createdAt: '2026-12-08T00:00:00Z', readAt: null },
      { id: 'n2', kind: 'suspend', message: 'Suspended', link: '/me', ref: null, createdAt: '2026-12-08T00:00:00Z', readAt: '2026-12-08T00:00:00Z' },
    ]);
    expect(html).toContain('<li class="ts-item" data-kind="gate:block" data-ref="photo:p_1" data-unread>');
    expect(html).toContain('<li class="ts-item" data-kind="suspend">');
    expect(html).toContain('We did not publish &lt;b&gt;it&lt;/b&gt;');
  });
});
