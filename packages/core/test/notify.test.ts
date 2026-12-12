// The `notify` hook (design-storage.md §5).
import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { inboxNotify, type Notice, type NotifyHook, type Storage, type StorageTx } from '@tskit/core';

import { type AnyDb, sql, storageFactories } from '../../kysely/test/storages.js';
import { actionBody, deliver, makeApp } from './harness.js';

const post = { id: 'p_1', typeId: 'T_post' };
const postRef = { entity: 'post', id: 'p_1' };
const user = (id: string) => ({ entity: 'user', id });

/** A storage whose library transactions fail on `find('reports')` while `fail.on` is set: after the decision's notice. */
function failingAfterNotice(storage: Storage, fail: { on: boolean }): Storage {
  const wrap = (t: StorageTx): StorageTx => ({
    ...t,
    handle: t.handle,
    lock: t.lock.bind(t),
    savepoint: t.savepoint.bind(t),
    find: (async (table: string, ...rest: unknown[]) => {
      if (fail.on && table === 'reports') throw new Error('storage failed after the notice');
      return (t.find as (...a: unknown[]) => unknown)(table, ...rest);
    }) as StorageTx['find'],
  });
  return { ...storage, transaction: (fn, o) => storage.transaction((t) => fn(o?.join ? t : wrap(t)), o) };
}

let outbox = '';

describe.each(storageFactories.filter(([name]) => name !== 'memory'))('notify hook on %s', (_name, make) => {
  async function setup(hook: NotifyHook | false, wrapStorage: (s: Storage) => Storage = (s) => s, waitMs?: number) {
    const { storage, db } = await make({ waitMs });
    // A table per test: on Postgres the tests share one database.
    outbox = `app_outbox_${randomBytes(4).toString('hex')}`;
    await sql`CREATE TABLE ${sql.table(outbox)} (msg text)`.execute(db!);
    const app = await makeApp({ storage: wrapStorage(storage), overrides: { notify: hook } });
    const rows = async () => (await sql<{ msg: string }>`SELECT msg FROM ${sql.table(outbox)}`.execute(db!)).rows.map((r) => r.msg);
    return { ...app, db: db!, rows, storage };
  }
  /** A hook that enqueues the notice in the app's own table, through ctx.tx. */
  const enqueue: NotifyHook = async (n, ctx) => {
    await sql`INSERT INTO ${sql.table(outbox)} (msg) VALUES (${`${n.cause}:${n.user.id}:${n.kind}`})`.execute(ctx.tx as AnyDb);
  };

  it("a write through ctx.tx commits with the decision, and rolls back with a failed dispatch", async () => {
    const fail = { on: true };
    const ran: string[] = [];
    const app = await setup(async (n, ctx) => {
      await enqueue(n, ctx);
      ctx.afterCommit(() => ran.push(n.kind));
    }, (s) => failingAfterNotice(s, fail));
    const body = actionBody({ effect: 'remove', item: post, moderator: true });
    expect((await deliver(app.ts, body)).status).toBe(500);
    expect(await app.rows()).toEqual([]);
    expect(ran).toEqual([]);
    fail.on = false;
    expect((await deliver(app.ts, body)).body.outcome).toBe('applied remove');
    expect(await app.rows()).toEqual(['decision:u_author:remove']);
    expect(ran).toEqual(['remove']);
  });

  it('a throwing hook rolls back its own writes, emits notify.failed, and the decision commits', async () => {
    const ran: string[] = [];
    const app = await setup(async (n, ctx) => {
      await enqueue(n, ctx);
      ctx.afterCommit(() => ran.push('never'));
      throw new Error('mail queue down');
    });
    const failed: Notice[] = [];
    app.ts.on('notify.failed', (e) => void failed.push(e.notice));
    expect((await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }))).body.outcome).toBe('applied remove');
    expect((await app.ts.status(postRef)).state).toBe('removed');
    expect(await app.rows()).toEqual([]);
    expect(ran).toEqual([]);
    expect(failed).toMatchObject([{ cause: 'decision', kind: 'remove', user: { id: 'u_author' } }]);
  });

  it.runIf(_name === 'sqlite')("a hook that timed out can't write through ctx.tx while the decision's transaction carries on", async () => {
    let attempted!: () => void;
    const lateAttempted = new Promise<void>((r) => (attempted = r));
    let late: Promise<unknown> | undefined;
    const app = await setup(
      async (n, ctx) => {
        await new Promise((r) => setTimeout(r, 100));
        // Past its 50 ms bound: the savepoint has rolled back, the transaction is still open.
        late = enqueue(n, ctx);
        attempted();
        await late;
      },
      // The decision's transaction waits, after the notice, until the late write was tried.
      (s) => ({
        ...s,
        transaction: (fn, o) =>
          s.transaction(
            (t) =>
              fn({
                ...t,
                find: (async (table: string, ...rest: unknown[]) => {
                  if (table === 'reports') await lateAttempted;
                  return (t.find as (...a: unknown[]) => unknown)(table, ...rest);
                }) as StorageTx['find'],
              }),
            o,
          ),
      }),
      50,
    );
    const failed: string[] = [];
    app.ts.on('notify.failed', (e) => void failed.push(String((e.error as Error).message)));
    expect((await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }))).body.outcome).toBe('applied remove');
    await expect(late).rejects.toThrow("tskit's transaction has ended");
    expect(await app.rows()).toEqual([]);
    expect(failed).toEqual([expect.stringContaining('hook notify did not finish')]);
  });

  it('afterCommit runs once, after the commit', async () => {
    let seenFromOutside: string | undefined;
    const app = await setup(async (_n, ctx) => {
      ctx.afterCommit(async () => {
        // Another connection sees the committed decision.
        seenFromOutside = (await app.ts.status(postRef)).state;
      });
    });
    await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
    expect(seenFromOutside).toBe('removed');
  });

  it("a rolled-back transaction attempt's afterCommit callbacks never run", async () => {
    const ran: string[] = [];
    let retried = false;
    const app = await setup(
      async (n, ctx) => void ctx.afterCommit(() => ran.push(n.message)),
      (s) => ({
        ...s,
        // A library transaction whose first attempt rolls back after the hook ran, then is retried (as on 40001).
        transaction: async (fn, o) => {
          if (!o?.join && !retried) {
            retried = true;
            await s.transaction(async (t) => {
              await fn(t);
              throw new Error('serialization failure');
            }).catch(() => {});
          }
          return s.transaction(fn, o);
        },
      }),
    );
    await app.ts.notify(user('u_rep'), { kind: 'k', message: 'once' });
    expect(retried).toBe(true);
    expect(ran).toEqual(['once']);
  });

  it('joined: ctx.joined is true, afterCommit throws, and the hook writes through the app transaction', async () => {
    const seen: { joined: boolean; error?: string; sameTx: boolean }[] = [];
    let appTx: unknown;
    const app = await setup(async (n, ctx) => {
      let error: string | undefined;
      try {
        ctx.afterCommit(() => {});
      } catch (e) {
        error = (e as Error).message;
      }
      seen.push({ joined: ctx.joined, error, sameTx: ctx.tx === appTx });
      if (ctx.joined) await enqueue(n, ctx);
    });
    await expect(
      app.db.transaction().execute(async (tx) => {
        appTx = tx;
        await app.ts.notify(user('u_rep'), { kind: 'k', message: 'm' }, { tx });
        await app.ts.recordEnforcement({ ref: postRef, effect: 'gate:hold', state: 'held', notice: 'Held: {target}' }, { tx });
        throw new Error('app rollback');
      }),
    ).rejects.toThrow('app rollback');
    expect(await app.rows()).toEqual([]);
    expect(seen).toEqual([
      { joined: true, error: 'afterCommit is unavailable inside your transaction: use ctx.tx, or deliver after your own commit', sameTx: true },
      { joined: true, error: 'afterCommit is unavailable inside your transaction: use ctx.tx, or deliver after your own commit', sameTx: true },
    ]);
    await app.db.transaction().execute((tx) => ((appTx = tx), app.ts.notify(user('u_rep'), { kind: 'k', message: 'm' }, { tx })));
    expect(await app.rows()).toEqual(['app:u_rep:k']);
  });

  it('joined inbox writes emit no notification.created, whether the app commits or rolls back', async () => {
    const app = await setup(inboxNotify());
    const created: string[] = [];
    app.ts.on('notification.created', (e) => void created.push(e.notification.kind));
    await expect(
      app.db.transaction().execute(async (tx) => {
        await app.ts.notify(user('u_rep'), { kind: 'k', message: 'm' }, { tx });
        throw new Error('app rollback');
      }),
    ).rejects.toThrow('app rollback');
    await app.db.transaction().execute((tx) => app.ts.recordEnforcement({ ref: postRef, effect: 'gate:hold', state: 'held', notice: 'Held: {target}' }, { tx }));
    expect(created).toEqual([]);
    expect((await app.ts.inbox(user('u_rep')).list()).length).toBe(0);
    expect((await app.ts.inbox(user('u_author')).list()).map((n) => n.kind)).toEqual(['gate:hold']);
    await app.ts.notify(user('u_rep'), { kind: 'own', message: 'm' });
    expect(created).toEqual(['own']);
  });

  it('notify.failed is emitted after the commit, once, and not for a rolled-back attempt', async () => {
    let attempt = 0;
    const app = await setup(
      async () => {
        throw new Error('hook down');
      },
      (s) => ({
        ...s,
        transaction: async (fn, o) => {
          // The first library transaction rolls back after the hook ran, then is retried (as on 40001).
          if (!o?.join && attempt++ === 0) {
            await s.transaction(async (t) => {
              await fn(t);
              throw new Error('serialization failure');
            }).catch(() => {});
          }
          return s.transaction(fn, o);
        },
      }),
    );
    const failed: string[] = [];
    app.ts.on('notify.failed', (e) => void failed.push(e.notice.message));
    await app.ts.notify(user('u_rep'), { kind: 'k', message: 'once' });
    expect(attempt).toBe(1);
    expect(failed).toEqual(['once']);
  });

  it('notices carry their cause', async () => {
    const causes: string[] = [];
    const app = await setup(async (n) => void causes.push(`${n.cause}:${n.kind}:${n.user.id}`));
    await app.ts.report({ reporter: user('u_rep'), target: postRef, policy: 'spam' });
    await app.ts.deliver();
    await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
    const [enf] = await app.ts.enforcementsFor(user('u_author'));
    const appeal = await app.ts.appeal({ user: user('u_author'), enforcementId: enf!.id, reason: 'please' });
    await app.ts.deliver();
    await deliver(app.ts, JSON.stringify({ appealId: appeal.id, appealDecision: 'REJECT', item: post, appealedBy: { id: 'u_author', typeId: 'T_user' } }));
    await app.ts.recordEnforcement({ ref: { entity: 'photo', id: 'ph_1' }, effect: 'gate:hold', state: 'held', notice: 'Held' });
    await deliver(app.ts, JSON.stringify({ id: 'ph_1', typeId: 'T_photo', data: {} }));
    await app.ts.notify(user('u_rep'), { kind: 'hello', message: 'hi' });
    expect(causes).toEqual([
      'decision:remove:u_author',
      'report_resolved:report_resolved:u_rep',
      'appeal_decided:appeal_rejected:u_author',
      'gate:gate:hold:u_author',
      'released:released:u_author',
      'app:hello:u_rep',
    ]);
    expect(app.ts.hasInbox).toBe(false);
    expect(await app.storage.count('notifications', {})).toBe(0);
  });
});

describe('default inbox and notify: false', () => {
  it('the default writes the inbox and emits notification.created after commit', async () => {
    const app = await makeApp();
    const created: string[] = [];
    app.ts.on('notification.created', (e) => void created.push(e.notification.kind));
    await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }));
    expect(app.ts.hasInbox).toBe(true);
    expect((await app.ts.inbox(user('u_author')).list()).map((n) => n.kind)).toEqual(['remove']);
    expect(created).toEqual(['remove']);
    expect((await app.ts.me(user('u_author'))).unread).toBe(1);
  });

  it('notify: false sends nothing and the decision still applies', async () => {
    const app = await makeApp({ overrides: { notify: false } });
    expect((await deliver(app.ts, actionBody({ effect: 'remove', item: post, moderator: true }))).body.outcome).toBe('applied remove');
    expect(app.ts.hasInbox).toBe(false);
    expect(await app.ts.storage.count('notifications', {})).toBe(0);
    expect((await app.ts.me(user('u_author'))).unread).toBe(0);
  });
});
