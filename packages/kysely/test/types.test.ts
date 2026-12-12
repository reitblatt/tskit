// The storage's transaction type flows into hooks and `{ tx }` options. Checked by `pnpm lint`
// (tsc -p tsconfig.test.json); the `it` only keeps vitest from reporting an empty file.
import type { Kysely, Transaction } from 'kysely';
import { describe, expectTypeOf, it } from 'vitest';

import {
  createFetchHandler,
  createTrustSafety,
  type EntityRef,
  type HookOptions,
  memoryStorage,
  type NotifyContext,
  type SqlExecutor,
  sqlStorage,
  type Storage,
  type TrustSafety,
  type TrustSafetyOptions,
} from '@tskit/core';
import { kyselyStorage } from '@tskit/kysely';

interface DB {
  posts: { id: string; hidden: number };
}
type Base = Omit<TrustSafetyOptions, 'storage' | 'load' | 'canReport'>;
declare const base: Base;
declare const db: Kysely<DB>;
declare const trx: Transaction<DB>;
declare const ref: EntityRef;

/** Never called: only type-checked. */
function kysely() {
  const ts = createTrustSafety({
    ...base,
    storage: kyselyStorage(db),
    load: {
      post: async (id, { tx }) => {
        expectTypeOf(tx).toEqualTypeOf<Kysely<DB> | undefined>();
        const row = await (tx ?? db).selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirst();
        return row ? { hidden: row.hidden } : null;
      },
    },
    relations: {
      byCreator: (_user, opts) => {
        expectTypeOf(opts).toEqualTypeOf<HookOptions<Kysely<DB>>>();
        return [];
      },
    },
    canReport: (_input, { tx }) => {
      expectTypeOf(tx).toEqualTypeOf<Kysely<DB> | undefined>();
      return true;
    },
    notify: async (_notice, ctx) => {
      expectTypeOf(ctx).toEqualTypeOf<NotifyContext<Kysely<DB>>>();
    },
  });
  expectTypeOf(ts).toEqualTypeOf<TrustSafety<undefined, Kysely<DB>>>();
  expectTypeOf(ts.storage).toEqualTypeOf<Storage<Kysely<DB>>>();
  // A Kysely transaction is a Kysely<DB>.
  void ts.enqueueSync(ref, { tx: trx });
  void ts.in(trx).isActive(ref);
  // @ts-expect-error: not a transaction of this storage
  void ts.enqueueSync(ref, { tx: 'nope' });
  // @ts-expect-error: not a transaction of this storage
  ts.in({ query: () => {} });
  // Adapters take any TrustSafety.
  createFetchHandler(ts, { getUser: () => null });
}

/** An executor with its own handle type: `sqlStorage<Tx>` carries it. */
interface PgClient {
  query(sql: string): Promise<unknown>;
}
declare const executor: SqlExecutor<PgClient>;
declare const client: PgClient;

function sql() {
  const storage = sqlStorage(executor);
  expectTypeOf(storage).toEqualTypeOf<Storage<PgClient>>();
  const ts = createTrustSafety({
    ...base,
    storage,
    load: { post: (_id, { tx }) => (expectTypeOf(tx).toEqualTypeOf<PgClient | undefined>(), null) },
    canReport: () => true,
  });
  void ts.status(ref, { tx: client });
  // @ts-expect-error: a Kysely handle isn't this storage's transaction
  void ts.status(ref, { tx: db });
}

/** Storages without a transaction type, and callers that don't name one, keep `unknown`. */
function untyped() {
  const ts = createTrustSafety({ ...base, storage: memoryStorage(), load: { post: (_id, { tx }) => (expectTypeOf(tx).toBeUnknown(), null) }, canReport: () => true });
  expectTypeOf(ts).toEqualTypeOf<TrustSafety<undefined, unknown>>();
  void ts.enqueueSync(ref, { tx: 'anything' });
  const annotated: TrustSafety = ts;
  // An explicitly unknown hook still accepts a typed storage.
  const typed = createTrustSafety({ ...base, storage: kyselyStorage(db), load: { post: (_id: string, _opts: { tx?: unknown }) => null }, canReport: () => true });
  expectTypeOf(typed).toEqualTypeOf<TrustSafety<undefined, Kysely<DB>>>();
  return annotated;
}

/** A typed TrustSafety still fits the annotations callers wrote before `Tx` existed. */
interface Media {
  scan(): void;
}
declare const media: Media;
const takesTs = (ts: TrustSafety) => ts;
const takesMediaTs = (ts: TrustSafety<Media>) => ts;

function annotations() {
  const k = createTrustSafety({ ...base, storage: kyselyStorage(db), load: {}, canReport: () => true });
  const kAnnotated: TrustSafety = k;
  takesTs(k);
  const kMedia = createTrustSafety({ ...base, media: () => media, storage: kyselyStorage(db), load: {}, canReport: () => true });
  expectTypeOf(kMedia).toEqualTypeOf<TrustSafety<Media, Kysely<DB>>>();
  const kMediaAnnotated: TrustSafety<Media> = kMedia;
  takesMediaTs(kMedia);

  const s = createTrustSafety({ ...base, storage: sqlStorage(executor), load: {}, canReport: () => true });
  const sAnnotated: TrustSafety = s;
  takesTs(s);
  const sMedia = createTrustSafety({ ...base, media: () => media, storage: sqlStorage(executor), load: {}, canReport: () => true });
  expectTypeOf(sMedia).toEqualTypeOf<TrustSafety<Media, PgClient>>();
  const sMediaAnnotated: TrustSafety<Media> = sMedia;
  takesMediaTs(sMedia);

  // The inferred type keeps `{ tx }` typed; the annotations loosen it to `unknown`, as
  // TrustSafety's doc comment warns.
  // @ts-expect-error: not a transaction of this storage
  void kMedia.status(ref, { tx: client });
  void kAnnotated.status(ref, { tx: client });
  void kMediaAnnotated.status(ref, { tx: 'anything' });
  return [kAnnotated, kMediaAnnotated, sAnnotated, sMediaAnnotated];
}

describe('transaction type parameter', () => {
  it('is checked by tsc', () => {
    expectTypeOf(kysely).toBeFunction();
    expectTypeOf(sql).toBeFunction();
    expectTypeOf(untyped).toBeFunction();
    expectTypeOf(annotations).toBeFunction();
  });
});
