import { describe, expect, it } from 'vitest';

import { backoffDelay, DEFAULT_BACKOFF_MS, memoryStorage, Outbox, type OutboxOptions, type OutboxRow, type ScheduleJob, type Storage } from '@tskit/core';

import { storages } from '../../kysely/test/storages.js';
import { createR3Guard } from '../src/r3/guard.js';
import { coopError } from './harness.js';

const quiet = { warn() {}, error() {} };

describe('backoff', () => {
  it('runs 1s, 5s, 30s, 2m, 10m and then stays at 10m', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map((n) => backoffDelay(n))).toEqual([1_000, 5_000, 30_000, 120_000, 600_000, 600_000, 600_000]);
    expect(DEFAULT_BACKOFF_MS).toHaveLength(5);
  });

  it('refuses a lease shorter than twice the Coop client timeout', () => {
    expect(() => new Outbox({ storage: memoryStorage(), send: async () => ({}), leaseMs: 39_999 })).toThrow(RangeError);
  });
});

describe.each(storages)('Outbox on %s storage', (_name, makeStorage) => {
  async function setup(send: (row: OutboxRow) => Promise<unknown>, opts: Partial<OutboxOptions> = {}) {
    let now = 1_000_000;
    const storage: Storage = await makeStorage();
    const delivered: string[] = [];
    const parked: string[] = [];
    const outbox = new Outbox({
      storage,
      send,
      now: () => now,
      intervalMs: false,
      onDelivered: async (_t, row) => void delivered.push(row.orderKey),
      onParked: async (_t, row) => void parked.push(row.orderKey),
      log: quiet,
      ...opts,
    });
    const enqueue = (kind: OutboxRow['kind'], key: string, payload: unknown) => storage.transaction((t) => outbox.enqueue(t, kind, key, payload));
    const guard = createR3Guard({ storage, config: {} as never, maxAttempts: outbox.maxAttempts, webhooks: { maxConcurrent: 1, waitMs: 1, dispatchMs: 1 }, log: quiet });
    return { outbox, storage, delivered, parked, enqueue, sentRows: (key: string) => guard.sentRows(key), advance: (ms: number) => (now += ms) };
  }

  it('delivers in order and records success', async () => {
    const sent: string[] = [];
    const { outbox, delivered, enqueue } = await setup(async (row) => sent.push(row.orderKey));
    await enqueue('item', 'a', {});
    await enqueue('report', 'b', {});
    await outbox.drain();
    expect(sent).toEqual(['a', 'b']);
    expect(delivered).toEqual(['a', 'b']);
    expect(await outbox.pending()).toHaveLength(0);
  });

  it('retries 5xx, 429 and network errors on the backoff schedule', async () => {
    const failures = [coopError(503), coopError(429), new TypeError('fetch failed')];
    let calls = 0;
    const { outbox, storage, advance, delivered, enqueue } = await setup(async () => {
      calls++;
      const f = failures.shift();
      if (f) throw f;
    });
    const row = await enqueue('item', 'k', {});
    await outbox.drain();
    expect(await storage.get('outbox', row.id)).toMatchObject({ status: 'pending', attempts: 1, lastError: 'HTTP 503', claimToken: null, leaseUntil: 0 });

    advance(999);
    await outbox.drain();
    expect(calls).toBe(1);
    advance(1);
    await outbox.drain();
    expect(calls).toBe(2);
    advance(5_000);
    await outbox.drain();
    expect(await storage.get('outbox', row.id)).toMatchObject({ status: 'pending', attempts: 3, lastError: 'fetch failed' });
    advance(30_000);
    await outbox.drain();
    expect(await storage.get('outbox', row.id)).toMatchObject({ status: 'done', attempts: 4, lastError: null });
    expect(delivered).toEqual(['k']);
  });

  it('parks other 4xx immediately, keeping the error', async () => {
    const { outbox, parked, storage, enqueue, sentRows } = await setup(async () => {
      throw coopError(400);
    });
    const row = await enqueue('report', 'r', {});
    await outbox.drain();
    expect(await storage.get('outbox', row.id)).toMatchObject({ status: 'parked', attempts: 1, lastError: 'HTTP 400' });
    expect(parked).toEqual(['r']);
    expect(await outbox.parked()).toHaveLength(1);
    // Coop rejected it: not a version Coop has.
    expect(await sentRows('r')).toEqual([]);
  });

  it('parks retryable failures after maxAttempts', async () => {
    const { outbox, advance, parked, enqueue, sentRows } = await setup(
      async () => {
        throw coopError(500);
      },
      { maxAttempts: 3 },
    );
    await enqueue('item', 'x', {});
    for (let i = 0; i < 3; i++) {
      await outbox.drain();
      advance(600_000);
    }
    expect(parked).toEqual(['x']);
    // One of the failed attempts may have reached Coop.
    expect(await sentRows('x')).toHaveLength(1);
  });

  it('keeps the default maxAttempts (20) when the option is passed as undefined', async () => {
    const { outbox, advance, parked, enqueue } = await setup(
      async () => {
        throw coopError(500);
      },
      { maxAttempts: undefined },
    );
    await enqueue('item', 'x', {});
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
    const { outbox, advance, enqueue } = await setup(async (row) => {
      if (failFirst && (row.payload as { v: number }).v === 1) {
        failFirst = false;
        throw coopError(502);
      }
      sent.push(`${row.orderKey}@${(row.payload as { v: number }).v}`);
    });
    await enqueue('item', 'post:1', { v: 1 });
    await enqueue('item', 'post:1', { v: 2 });
    await enqueue('item', 'post:2', { v: 1 });
    await outbox.drain();
    expect(sent).toEqual(['post:2@1']);
    advance(1_000);
    await outbox.drain();
    expect(sent).toEqual(['post:2@1', 'post:1@1', 'post:1@2']);
  });

  it('shares one run between concurrent drains', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { outbox, enqueue } = await setup(async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    });
    for (let i = 0; i < 5; i++) await enqueue('item', `k${i}`, {});
    await Promise.all([outbox.drain(), outbox.drain(), outbox.drain()]);
    expect(maxInFlight).toBe(1);
    expect(await outbox.pending()).toHaveLength(0);
  });

  it('a row being sent is claimed, with attempts incremented, and counts as handed to Coop', async () => {
    let seen: OutboxRow | undefined;
    let release!: () => void;
    const { outbox, enqueue, storage, sentRows } = await setup(async (row) => {
      seen = (await storage.get('outbox', row.id))!;
      await new Promise<void>((r) => (release = r));
    });
    await enqueue('item', 'k', {});
    const drained = outbox.drain();
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toMatchObject({ status: 'pending', attempts: 1, leaseUntil: 1_000_000 + 60_000 });
    expect(seen!.claimToken).toEqual(expect.any(String));
    expect(await sentRows('k')).toHaveLength(1);
    release();
    await drained;
  });

  it('drain({ maxMs }) stops when the time is up and releases claimed rows it has not sent', async () => {
    const sent: string[] = [];
    const { outbox, enqueue, storage } = await setup(
      async (row) => {
        sent.push(row.orderKey);
        await new Promise((r) => setTimeout(r, 30));
      },
      { batch: 5 },
    );
    for (let i = 0; i < 5; i++) await enqueue('item', `k${i}`, {});
    await outbox.drain({ maxMs: 10 });
    expect(sent).toEqual(['k0']);
    const rows = await storage.find('outbox', {}, { orderBy: 'pos' });
    expect(rows.map((r) => [r.status, r.attempts, r.claimToken, r.leaseUntil])).toEqual([
      ['done', 1, null, 0],
      ...Array.from({ length: 4 }, () => ['pending', 0, null, 0]),
    ]);
    await outbox.drain();
    expect(sent).toHaveLength(5);
  });

  it('close() releases claimed rows not sent yet', async () => {
    let release!: () => void;
    const { outbox, enqueue, storage } = await setup(async () => new Promise<void>((r) => (release = r)), { batch: 3 });
    for (let i = 0; i < 3; i++) await enqueue('item', `k${i}`, {});
    const drained = outbox.drain();
    await new Promise((r) => setTimeout(r, 20));
    const closed = outbox.close();
    release();
    await Promise.all([drained, closed]);
    const rows = await storage.find('outbox', {}, { orderBy: 'pos' });
    expect(rows.map((r) => [r.status, r.attempts, r.claimToken])).toEqual([
      ['done', 1, null],
      ['pending', 0, null],
      ['pending', 0, null],
    ]);
  });

  it('a record whose claim was taken over is fenced off', async () => {
    const warnings: string[] = [];
    let row!: OutboxRow;
    const { outbox, enqueue, storage } = await setup(
      async () => {
        // The lease ended and another instance claimed the row while this send was in flight.
        await storage.update('outbox', { id: row.id }, { claimToken: 'other', leaseUntil: 9e15 });
      },
      { log: { warn: (m: string) => void warnings.push(m), error() {} } },
    );
    row = await enqueue('item', 'k', {});
    await outbox.drain();
    expect(await storage.get('outbox', row.id)).toMatchObject({ status: 'pending', claimToken: 'other' });
    expect(warnings).toContainEqual(expect.stringContaining('claim lost'));
  });

  describe('queue mode', () => {
    it('schedules each new row after commit, and a retry at its nextAttemptAt', async () => {
      const jobs: ScheduleJob[] = [];
      let fail = true;
      const { outbox, enqueue } = await setup(
        async () => {
          if (fail) {
            fail = false;
            throw coopError(503);
          }
        },
        { schedule: async (job) => void jobs.push(job) },
      );
      const row = await enqueue('item', 'k', {});
      outbox.committed([row]);
      expect(jobs).toEqual([{ key: 'k', runAt: 1_000_000 }]);
      await outbox.drainKey('k');
      expect(jobs[1]).toEqual({ key: 'k', runAt: 1_000_000 + 1_000 });
    });

    it('logs and swallows schedule errors; the sweep delivers the row', async () => {
      const warnings: string[] = [];
      const sent: string[] = [];
      const { outbox, enqueue } = await setup(async (r) => void sent.push(r.orderKey), {
        schedule: async () => {
          throw new Error('queue down');
        },
        log: { warn: (m: string) => void warnings.push(m), error() {} },
      });
      const row = await enqueue('item', 'k', {});
      outbox.committed([row]);
      await new Promise((r) => setTimeout(r, 5));
      expect(warnings).toContainEqual(expect.stringContaining('queue down'));
      await outbox.drain();
      expect(sent).toEqual(['k']);
    });

    it('scheduleIn runs the hook in the transaction, and its failure does not abort it', async () => {
      const warnings: string[] = [];
      const { outbox, storage } = await setup(async () => {}, {
        schedule: async () => {
          throw new Error('queue down');
        },
        log: { warn: (m: string) => void warnings.push(m), error() {} },
      });
      const row = await storage.transaction(async (t) => {
        const r = await outbox.enqueue(t, 'item', 'k', {});
        await outbox.scheduleIn(t, r);
        return r;
      });
      expect(await storage.get('outbox', row.id)).toMatchObject({ status: 'pending' });
      expect(warnings).toContainEqual(expect.stringContaining('queue down'));
    });

    it('drainKey sends every due row of the key in order, and only that key', async () => {
      const sent: string[] = [];
      const { outbox, enqueue } = await setup(async (r) => void sent.push(`${r.orderKey}@${(r.payload as { v: number }).v}`), { batch: 1 });
      for (const v of [1, 2, 3]) await enqueue('item', 'a', { v });
      await enqueue('item', 'b', { v: 1 });
      await outbox.drainKey('a');
      expect(sent).toEqual(['a@1', 'a@2', 'a@3']);
    });

    it('drainKey throws when the database is down', async () => {
      const { outbox, storage, enqueue } = await setup(async () => {});
      await enqueue('item', 'a', {});
      storage.dueOutboxHeads = async () => {
        throw new Error('connection refused');
      };
      await expect(outbox.drainKey('a')).rejects.toThrow('connection refused');
    });
  });
});
