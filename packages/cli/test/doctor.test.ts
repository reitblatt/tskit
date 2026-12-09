import { describe, expect, it } from 'vitest';

import { memoryStorage, type WebhookEventRow } from '@tskit/core';

import { checkDelivery, lastFromCoop } from '../src/cli.js';

describe('doctor: item syncs, reports and appeals', () => {
  it('reports rejected items and failed reports as problems, and retrying ones as warnings', async () => {
    const storage = memoryStorage();
    await storage.recordItem('photo:p1', { doneGen: 0, lastError: 'Coop POST /items/async/ -> 422: bad', rejectedAt: '2026-12-01T00:00:00.000Z' });
    await storage.enqueueItem('photo:p2', 0);
    await storage.claim('items', 'photo:p2', 0, 40_000);
    await storage.recordItem('photo:p2', { lastError: 'Coop POST /items/async/ -> 503: down' });
    const base = { reporter: 'u', target: 'photo:p1', policy: 'spam', details: '', coopReportId: null, resolution: null, createdAt: 'now', resolvedAt: null, payload: {}, nextAttemptAt: 0, claimedUntil: null };
    await storage.insert('reports', { ...base, id: 'r1', status: 'failed', attempts: 1, lastError: '400' });
    await storage.insert('reports', { ...base, id: 'r2', reporter: 'v', status: 'pending', attempts: 3, lastError: '401' });
    const out = { ok: [] as string[], bad: [] as string[], warn: [] as string[] };
    await checkDelivery(storage, { ok: (m) => out.ok.push(m), bad: (m) => out.bad.push(m), warn: (m) => out.warn.push(m) });
    expect(out.bad).toEqual(['1 item(s) rejected by Coop; each is sent again after its next edit:', '1 report(s) rejected by Coop (failed):']);
    expect(out.warn).toEqual(['1 item sync(s) failed on their last attempt and are retried:', '1 enqueued item sync(s) backing off', '1 report(s) backing off:']);
    expect(out.ok).toEqual(['no failed appeals']);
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
