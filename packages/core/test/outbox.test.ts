import { describe, expect, it } from 'vitest';

import { backoffDelay, DEFAULT_BACKOFF_MS, memoryStorage, Outbox, type OutboxRow } from '@tskit/core';

import { coopError } from './harness.js';

function setup(send: (row: OutboxRow) => Promise<unknown>, opts: { maxAttempts?: number } = {}) {
  let now = 1_000_000;
  const storage = memoryStorage();
  const delivered: string[] = [];
  const parked: string[] = [];
  const outbox = new Outbox({
    storage,
    send,
    now: () => now,
    maxAttempts: opts.maxAttempts,
    onDelivered: (row) => delivered.push(row.key),
    onParked: (row) => parked.push(row.key),
    log: { warn() {}, error() {} },
  });
  return { outbox, storage, delivered, parked, advance: (ms: number) => (now += ms) };
}

describe('backoff', () => {
  it('runs 1s, 5s, 30s, 2m, 10m and then stays at 10m', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map((n) => backoffDelay(n))).toEqual([1_000, 5_000, 30_000, 120_000, 600_000, 600_000, 600_000]);
    expect(DEFAULT_BACKOFF_MS).toHaveLength(5);
  });
});

describe('Outbox', () => {
  it('delivers in order and records success', async () => {
    const sent: string[] = [];
    const { outbox, delivered } = setup(async (row) => sent.push(row.key));
    outbox.enqueue('item', 'a', {});
    outbox.enqueue('report', 'b', {});
    await outbox.drain();
    expect(sent).toEqual(['a', 'b']);
    expect(delivered).toEqual(['a', 'b']);
    expect(outbox.pending()).toHaveLength(0);
  });

  it('retries 5xx, 429 and network errors on the backoff schedule', async () => {
    const failures = [coopError(503), coopError(429), new TypeError('fetch failed')];
    let calls = 0;
    const { outbox, storage, advance, delivered } = setup(async () => {
      calls++;
      const f = failures.shift();
      if (f) throw f;
    });
    const row = outbox.enqueue('item', 'k', {});
    await outbox.drain();
    expect(storage.get('tskit_outbox', row.id)).toMatchObject({ status: 'pending', attempts: 1, lastError: 'HTTP 503' });

    advance(999);
    await outbox.drain();
    expect(calls).toBe(1);
    advance(1);
    await outbox.drain();
    expect(calls).toBe(2);
    advance(5_000);
    await outbox.drain();
    expect(storage.get('tskit_outbox', row.id)).toMatchObject({ status: 'pending', attempts: 3, lastError: 'fetch failed' });
    advance(30_000);
    await outbox.drain();
    expect(storage.get('tskit_outbox', row.id)).toMatchObject({ status: 'done', attempts: 4, lastError: null });
    expect(delivered).toEqual(['k']);
  });

  it('parks other 4xx immediately, keeping the error', async () => {
    const { outbox, parked, storage } = setup(async () => {
      throw coopError(400);
    });
    const row = outbox.enqueue('report', 'r', {});
    await outbox.drain();
    expect(storage.get('tskit_outbox', row.id)).toMatchObject({ status: 'parked', attempts: 1, lastError: 'HTTP 400' });
    expect(parked).toEqual(['r']);
    expect(outbox.parked()).toHaveLength(1);
    // Coop rejected it: not a version Coop has.
    expect(outbox.sentRows('r')).toEqual([]);
  });

  it('parks retryable failures after maxAttempts', async () => {
    const { outbox, advance, parked } = setup(
      async () => {
        throw coopError(500);
      },
      { maxAttempts: 3 },
    );
    outbox.enqueue('item', 'x', {});
    for (let i = 0; i < 3; i++) {
      await outbox.drain();
      advance(600_000);
    }
    expect(parked).toEqual(['x']);
    // One of the failed attempts may have reached Coop.
    expect(outbox.sentRows('x')).toHaveLength(1);
  });

  it('keeps the default maxAttempts (20) when the option is passed as undefined', async () => {
    const { outbox, advance, parked } = setup(async () => {
      throw coopError(500);
    });
    outbox.enqueue('item', 'x', {});
    for (let i = 0; i < 19; i++) {
      await outbox.drain();
      advance(600_000);
    }
    expect(parked).toEqual([]);
    await outbox.drain();
    expect(parked).toEqual(['x']);
  });

  it('holds later rows with the same key behind a failing one', async () => {
    let failFirst = true;
    const sent: string[] = [];
    const { outbox, advance } = setup(async (row) => {
      if (failFirst && (row.payload as { v: number }).v === 1) {
        failFirst = false;
        throw coopError(502);
      }
      sent.push(`${row.key}@${(row.payload as { v: number }).v}`);
    });
    outbox.enqueue('item', 'post:1', { v: 1 });
    outbox.enqueue('item', 'post:1', { v: 2 });
    outbox.enqueue('item', 'post:2', { v: 1 });
    await outbox.drain();
    expect(sent).toEqual(['post:2@1']);
    advance(1_000);
    await outbox.drain();
    expect(sent).toEqual(['post:2@1', 'post:1@1', 'post:1@2']);
  });

  it('shares one run between concurrent drains', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { outbox } = setup(async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    });
    for (let i = 0; i < 5; i++) outbox.enqueue('item', `k${i}`, {});
    await Promise.all([outbox.drain(), outbox.drain(), outbox.drain()]);
    expect(maxInFlight).toBe(1);
    expect(outbox.pending()).toHaveLength(0);
  });
});
