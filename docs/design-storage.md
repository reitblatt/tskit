# Design revision: storage

Status: proposed, 2026-12-09 (revision 5, after review rounds 1–5). Supersedes [design.md](design.md) §3.6 and the two §7 rows on synchronous storage. Everything else in design.md stands.

The prototype's storage is a synchronous adapter over `node:sqlite`, so that `ts.submit()` could write its outbox row inside the app's own `BEGIN … COMMIT` on a shared connection. That is what `busy()`, `whenIdle`, `whenIdleThen`, `StorageBusyError` and `busyTimeoutMs` exist for. Real apps run Postgres (or MySQL) through Kysely, Prisma, Drizzle, Knex or Lucid. These are all async, often run as several instances, and sometimes come with a job queue. This revision makes storage async, passes the app's transaction explicitly, and makes the outbox and webhook handling correct across instances.

Supported and tested:

| Dialect | Instances | Connection |
| --- | --- | --- |
| Postgres | any number | a pool (multiple connections). Single-connection Postgres, e.g. PGlite, is rejected (§2.3) |
| SQLite through Kysely | one process, and one Kysely instance, per database file | single connection |

MySQL is out of scope for this revision (§12).

## 1. Decisions

| Decision | Why |
| --- | --- |
| `Storage` is async. Core ships `sqlStorage(executor)`, which generates its own SQL for Postgres and SQLite, and `memoryStorage()` | One SQL implementation is tested against both dialects. Another ORM needs only a small executor per driver (§2.2) |
| First adapter: `@tskit/kysely`, `kyselyStorage(db)`, with `kysely` as a peer dependency | Kysely is the first target. Core stays free of dependencies |
| `node:sqlite` stays only behind Kysely's `SqliteDialect`, through a 25-line shim `nodeSqlite(DatabaseSync)`. There is no raw `node:sqlite` adapter | Kysely's mutex on the single connection keeps transactions from interleaving. A raw adapter would need the `busy()` machinery again. The shim avoids `better-sqlite3`, which has a native build and an install script |
| The transaction is explicit. Every method that reads or writes storage or calls an app hook takes `{ tx }`, passes it to every hook it calls (`load`, `relations.*`, `canReport`, `canView`, `describe`), and runs its own SQL on it. `ts.in(tx)` binds it | "Saved" then implies "will reach Coop", and no library read inside an app transaction goes to another connection |
| Hooks always get a handle with the app's Kysely plugins. Library SQL runs on `handle.withoutPlugins()` | A loader written for the app's `CamelCasePlugin` keeps working inside transactions the library opens |
| Without `{ tx }`, a library call runs in a transaction of its own and commits before it returns | This is the natural behaviour for apps without transactions, and for effects |
| `await ts.ready()` is required once at startup. Before it has succeeded, every storage-touching method throws "call await ts.ready() first" | The schema check runs once, outside any app transaction, instead of on whichever call comes first |
| Locks are native and transaction-scoped. On Postgres, `pg_advisory_xact_lock(class, fnv1a32(key))`, with one class id per lock kind. On SQLite and memory, `lock()` does nothing: library transactions start with `BEGIN IMMEDIATE`, on the one connection | No lock table, and it works inside joined app transactions and under PgBouncer transaction pooling |
| `submit` takes `item:<entity>:<id>` as its first lock and runs the loader under it | Outbox order (`pos`) then follows the order in which versions were loaded, and so committed |
| Isolation of joined transactions, checked on Postgres: `submit` accepts only READ COMMITTED; `report`, `appeal` and `recordEnforcement` accept READ COMMITTED or SERIALIZABLE; read-only methods accept any level. Each passes its accepted levels as `transaction({ join, isolation })`. Library-owned Postgres transactions run at READ COMMITTED, with 3 attempts in total on 40001/40P01 | Under REPEATABLE READ or SERIALIZABLE, the snapshot can be taken before the item lock is granted. The loader then reads the version an earlier submit has since replaced, and sends it last; SERIALIZABLE raises no 40001 for it |
| Duplicate reports and appeals are refused by unique indexes (`INSERT … ON CONFLICT DO NOTHING`) | A natural key exists. It holds under any interleaving and doesn't abort a READ COMMITTED joined transaction. Under SERIALIZABLE, a concurrent duplicate can surface as 40001 from `ON CONFLICT DO NOTHING`, which the app retries |
| On single-connection storages (SQLite, memory), every wait for the connection and every app hook the library calls inside a transaction (its own or a joined one) is bounded by 5 s. Past it, the call rejects with an error naming the cause, and the transaction rolls back. A joined `schedule()` gets the same limit; its timeout is logged and swallowed, and the sweep delivers the row | A hook or call that ignores `{ tx }` would otherwise freeze the database forever |
| Effects run outside library transactions, as today, at least once, and must be idempotent | A transaction held across app code invites deadlocks and holds locks during the app's I/O |
| The outbox is ordered by a database-assigned `pos`. A row is claimed with a lease. Claim and record are each fenced by a conditional `UPDATE … RETURNING id` | Per-key order doesn't depend on instance clocks. A crashed instance's rows are re-sent after the lease ends. Delivery stays at least once (R7) |
| R3 copy serialization is a lock on the body hash, held while the copy is dispatched. On Postgres that is `wh:` in one dispatch transaction that also holds the ledger writes. On SQLite and memory it is an in-process keyed mutex. A copy that gets the lock is processed normally | It adds the least R3 code. The Postgres lock is released by commit or by a dead connection, so it fences itself |
| Ledger writes re-check the R3 guards, the `existing` lookup and dismiss holds under `lock('ref:<refKey>')` | Two different bodies for one item can't both pass the checks and both write |
| Queue mode: the queue replaces the poller as the trigger; rows stay in the library table | (1) Report and appeal status follow delivery and must commit with the outbox outcome. (2) `doctor`, `outbox.parked()` and the backoff and park rules need one place where rows and their errors live. (3) Leases fence duplicate sends. (4) R3 reads the item's version history from the outbox. Reasons 1–3 stay after R3 is fixed. **This differs from the brief, which offered the app's queue instead of the table; it needs owner sign-off** |
| Versioned migrations are generated per dialect from one definition in core. `migrate(storage)` and `tskit migrate` apply them; `tskit migrations sql` prints them | Apps keep their own migration tool; the library never runs DDL on its own at startup |
| snake_case columns, `tablePrefix` (default `tskit_`), and on Postgres an optional `schema`, all through one `qualify()` | A separate schema keeps Prisma Migrate and Drizzle Kit away from the library's tables (§3.4) |
| R3's `seq` stays as `nextSeq()` (wall clock × 1000, monotonic within one process) | It only orders decisions against submissions for R3 guards, where events are seconds apart (§4.6) |
| The R3 workaround code moves into `packages/core/src/r3/` behind one interface (§6), and grows only where correctness across instances needs it | So it can be deleted once Coop signs a delivery id and a timestamp |
| Forum moves to Postgres (database `tskit_forum` on `localhost:5432`). Photos moves to Kysely on SQLite | Both dialects are exercised E2E |

## 2. Interfaces

### 2.1 `Storage` (core)

```ts
export type Cond<V> = V | null | { lt: V } | { lte: V } | { gt: V } | { gte: V } | { in: readonly V[] };
export type Where<R> = { [K in keyof R]?: Cond<NonNullable<R[K]>> };   // AND of all keys; null = IS NULL
export interface FindOptions<R> { orderBy?: keyof R & string; desc?: boolean; limit?: number; columns?: (keyof R & string)[] }

export interface StorageOps {
  /** With `onConflict: 'nothing'`, returns false instead of inserting when a unique index already has the row. */
  insert<T extends TableName>(table: T, row: Tables[T], opts?: { onConflict?: 'nothing' }): Promise<boolean>;
  get<T extends TableName>(table: T, id: string): Promise<Tables[T] | undefined>;
  find<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: FindOptions<Tables[T]>): Promise<Tables[T][]>;
  count<T extends TableName>(table: T, where: Where<Tables[T]>): Promise<number>;
  /** Returns the ids changed (`RETURNING id`). `where` must not be empty. */
  update<T extends TableName>(table: T, where: Where<Tables[T]>, patch: Partial<Tables[T]>): Promise<string[]>;
  /** `DELETE … WHERE id IN (SELECT id … LIMIT n) RETURNING id`, n default 1000; returns how many. Prune loops until 0. */
  delete<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: { limit?: number }): Promise<number>;
  /** Pending outbox rows that are first by `pos` among pending rows of their order_key, due, and not leased. */
  dueOutboxHeads(now: number, limit: number, key?: string): Promise<OutboxRow[]>;
}

export type LockKind = 'item' | 'ref' | 'wh' | 'outbox' | 'migrate';

export interface StorageTx extends StorageOps {
  /**
   * Postgres: pg_advisory_xact_lock(namespace + kind index, fnv1a32(key)). With `timeoutMs`
   * (library-owned transactions only), it loops pg_try_advisory_xact_lock until the deadline and
   * throws LockTimeout. SQLite and memory: no-op.
   */
  lock(kind: LockKind, key: string, opts?: { timeoutMs?: number }): Promise<void>;
  /** SAVEPOINT; rolls back to it if `fn` throws, then rethrows. */
  savepoint<R>(fn: () => Promise<R>): Promise<R>;
  /** The handle app hooks and `schedule()` receive as `tx`: it carries the app's Kysely plugins. */
  readonly handle: unknown;
}

export interface Storage<Tx = unknown> extends StorageOps {
  readonly dialect: 'postgres' | 'sqlite' | 'memory';
  /** False on single-connection storages (SQLite, memory): waits and hooks are bounded by 5 s. */
  readonly multipleConnections: boolean;
  /**
   * Runs `fn` in a new library transaction (Postgres: READ COMMITTED, 3 attempts on 40001/40P01
   * unless `retry: false`, so `fn` must only touch the database; SQLite: BEGIN IMMEDIATE). With
   * `join` (an app transaction handle), it runs `fn` inside that transaction once, with no commit,
   * rollback or retry. A `join` that isn't a transaction handle, or has an isolation level the
   * calling method doesn't accept (§1), throws.
   */
  transaction<R>(
    fn: (tx: StorageTx) => Promise<R>,
    opts?: { join?: Tx; retry?: boolean; isolation?: readonly ('read committed' | 'repeatable read' | 'serializable')[] },   // isolation: levels a joined tx may have; default any
  ): Promise<R>;
  migrate(): Promise<string[]>;
  /** Migration ids the database lacks. Throws on prototype tables (§3.2). */
  missingMigrations(): Promise<string[]>;
}
```

`StorageOps` on `Storage` itself runs each statement in autocommit. `Tables` keeps today's row types, plus `pos`, `leaseUntil` and `claimToken` on the outbox (§3). The SQL implementation maps camelCase fields to snake_case columns.

### 2.2 `SqlExecutor` and `sqlStorage` (core)

```ts
export interface SqlExecutor<Tx = unknown> {
  readonly dialect: 'postgres' | 'sqlite';
  readonly placeholders?: 'dollar' | 'question';      // default: $n on Postgres, ? on SQLite
  readonly multipleConnections: boolean;
  /** One statement on `tx` (without the app's plugins), or autocommit; returns SELECT or RETURNING rows, else []. */
  query(sql: string, params: unknown[], opts?: { tx?: Tx; signal?: AbortSignal }): Promise<Record<string, unknown>[]>;
  /** Postgres: READ COMMITTED. SQLite: BEGIN IMMEDIATE; `signal` cancels waiting for the connection. `fn` gets the hook handle. */
  transaction<R>(fn: (tx: Tx) => Promise<R>, opts?: { signal?: AbortSignal }): Promise<R>;
  /** App transactions, plus handles this executor created (tracked in a WeakSet). */
  isTransaction(handle: unknown): handle is Tx;
  /** Postgres: `SHOW transaction_isolation`. */
  isolationOf?(tx: Tx): Promise<string>;   // cached per handle in a WeakMap
  /** Postgres 40001, 40P01. */
  isRetryable(e: unknown): boolean;
}
export function sqlStorage<Tx>(executor: SqlExecutor<Tx>, opts?: { tablePrefix?: string; schema?: string; lockNamespace?: number }): Storage<Tx>;
```

How `sqlStorage` writes its SQL:

- **Results.** No affected-row counts are needed: fences and counts use `RETURNING id` (SQLite 3.35+; `node:sqlite` ships 3.54).
- **Identifiers.** `qualify(table)` gives `"<schema>"."<prefix><table>"`. `schema` is Postgres-only; passing it on SQLite throws.
- **Values.** JSON is stored as text. Booleans are `true`/`false` on Postgres and `1`/`0` on SQLite. Bigints are decoded with `Number()`, since `pg` returns `int8` as a string; values stay below 2^53.
- **Lock ids.** The advisory lock class is `lockNamespace` (default `0x74736b00`) plus the kind's index, so `item:`, `ref:` and `wh:` keys can't collide with each other. The key part is the FNV-1a 32-bit hash of the key, as a signed int4.

Executors for other drivers are about 40 lines each, one per driver. They are untested sketches until they ship:

- **Prisma:** `(tx ?? prisma).$queryRawUnsafe(sql, ...p)`, with `$transaction(fn, { isolationLevel: 'ReadCommitted' })`.
- **Knex and Lucid:** `placeholders: 'question'` with `(tx ?? knex).raw(sql, p)`. The result is `rows` on `pg` and an array on SQLite.
- **Drizzle:** `(tx ?? db).execute(sql.join([sql.raw(part0), sql.param(v1), …]))`, or `.all()`/`.run()` on SQLite.

### 2.3 `@tskit/kysely`

```ts
export function kyselyStorage<DB>(db: Kysely<DB>, opts?: { tablePrefix?: string; schema?: string; dialect?: 'postgres' | 'sqlite'; lockNamespace?: number }): Storage<Kysely<DB>>;
export function nodeSqlite(db: DatabaseSync): SqliteDatabase;   // for new SqliteDialect({ database: nodeSqlite(db) })
```

The handle type is `Kysely<DB>`. A `Transaction<DB>` is one, and so is the connection-bound Kysely that `db.connection()` yields on SQLite.

- **`query`** runs `(tx ?? db).withoutPlugins().executeQuery(CompiledQuery.raw(sql, params), { signal })`. `withoutPlugins()` on a `Transaction`, `ControlledTransaction` or connection-bound Kysely stays on the same connection.
- **Library transactions** are opened on `db` itself, with its plugins, so hooks get the app's view of rows:
  - Postgres: `db.transaction().setIsolationLevel('read committed').execute(fn)`.
  - SQLite: `db.connection().execute(async (c) => { BEGIN IMMEDIATE; fn(c); COMMIT | ROLLBACK }, { signal: AbortSignal.timeout(5000) })`. `connection().execute` takes a signal, which abandons the wait on Kysely's connection mutex; `TransactionBuilder.execute` takes none.
- **`isTransaction(h)`** is true for `h.isTransaction === true` (`Transaction`, `ControlledTransaction`) or a handle in the executor's `WeakSet`. Passing the root `db` as `tx` throws.
- **Dialect.** `opts.dialect` if given. Otherwise `db.getExecutor().adapter` (marked `@internal`, pinned by a test), checked with `instanceof PostgresAdapter | SqliteAdapter`, then by the class names along its prototype chain. If neither matches, it throws, asking for `opts.dialect`.
- **Single-connection Postgres** (`supportsMultipleConnections === false`, e.g. PGlite) is rejected: "tskit needs a Postgres pool: the dispatch transaction and effects need separate connections".
- **`nodeSqlite`** adapts `StatementSync` to Kysely's `SqliteDatabase`: `reader` is `stmt.columns().length > 0` (true for `RETURNING`), and `all`, `run` and `iterate` spread the parameter array. The app passes its own Kysely instance; a second Kysely or `DatabaseSync` on the same file is unsupported.

### 2.4 `memoryStorage()`

Each transaction works on a copy of the tables, swapped in on commit, under one async mutex. A wait for the mutex rejects after 5 s, as on SQLite. `lock()` does nothing. `join` takes a handle from `memoryStorage().transaction()`. The unique indexes are enforced. Memory storage is for behaviour tests and can't show races.

### 2.5 Transaction model

```ts
await ts.ready();                                            // once, at startup
await db.transaction().execute(async (tx) => {
  await tx.updateTable('posts').set(edit).where('id', '=', id).execute();
  await ts.in(tx).submit(ts.ref('post', id));               // = ts.submit(ref, undefined, { tx })
});
```

**`ts.in(tx)`** returns an object with each `{ tx }`-taking method bound to `tx`. It is a thin wrapper of about 15 lines.

**`submit(ref, data?, { tx }?) → Promise<OutboxRow>`** runs in `storage.transaction(fn, { join: tx })`:

1. `lock('item', '<entity>:<id>')`.
2. Load the data, `data ?? await load[entity](id, { tx: t.handle })`; if nothing loads, throw `TsError('not_found')`. Then `toCoopItem`.
3. Insert the outbox row.
4. If joined, call `schedule` (§5).

After a library-owned commit, it calls `schedule` or kicks the poller. A joined row is sent by the next poll, or straight away if the app calls `ts.outbox.kick()` after committing.

**Ordering.** Two submits of one item serialize on the item lock. The later one loads after the earlier one committed, so it gets the higher `pos` and the newer data. Passed `data` is only as fresh as when the app read it. Pass it when it comes from the write in the same transaction; otherwise let the loader run under the lock.

**Lock order in app transactions.** A joined transaction holds each lock it takes until the app commits. Two app transactions that submit the same items in different orders, or that mix `submit` (an `item:` lock) and `recordEnforcement` (a `ref:` lock) in different orders, can deadlock. Postgres aborts one with 40P01, which is the app's to retry. Submitting in a consistent order (for example sorted by ref) avoids it.

**No `tx`.** The library commits its own transaction. The outbox row is saved even if the app's later write fails; the next submit corrects Coop.

**Single connection (SQLite, memory).**

- A library call without `{ tx }` while an app transaction holds the connection rejects after 5 s: "a transaction holds the only database connection: pass { tx } to ts.<method>()". So does a poller claim or a webhook that waits longer behind a long app transaction. The poller retries on its next tick, and a webhook answers 500.
- Each hook call inside a transaction, library-owned or joined, races the same 5 s. A hook that queries `db` instead of `tx` waits on the mutex the transaction holds. It then rejects with "hook load.post did not finish in 5 s (does it query db instead of tx?)", and the transaction rolls back: the library's own, or the app's, through the rejection.
- Hooks must not use `tx` after they return or reject. A slow hook that keeps using it would run its queries outside Kysely's mutex, since the connection provider doesn't check that the transaction has ended.

**Postgres pool.** A call without `{ tx }` from inside an app transaction goes to another pool connection. It isn't atomic with the app's write, and many such callers at once can exhaust the pool. Webhook dispatch also holds connections (§4.4). The pool needs at least `webhooks.maxConcurrent + 2` connections beyond what the app's own peak needs. This is documented; it can't be detected through Kysely.

**Readiness.** `ts.ready()` runs `missingMigrations()` in autocommit and memoizes only success. Storage-touching methods, `handleWebhook`, `drain` and `drainKey` throw "call await ts.ready() first" until it has succeeded. The poller, the prune timer and after-commit kicks start when `ready()` first succeeds. The examples call it before `listen`.

## 3. Schema and migrations

### 3.1 Tables

Each table is `qualify(name)`. Every table has primary key `id` (text) unless noted.

| Table | Columns (beyond `id`) | Indexes |
| --- | --- | --- |
| `outbox` | `pos` identity, `seq` bigint, `kind`, `order_key`, `ref_id`?, `payload` json, `status`, `attempts` int, `next_attempt_at` bigint, `lease_until` bigint default 0, `claim_token`?, `last_error`?, `created_at` iso, `delivered_at` iso?, `by_effect` bool | unique `pos`; (`order_key`, `pos`) `WHERE status = 'pending'`; (`status`, `next_attempt_at`); (`status`, `delivered_at`) |
| `webhook_events` | `event_id`, `hash`, `delivery_id`?, `kind`, `ref`?, `body`, `signature`?, `received_at` bigint, `processed_at` bigint?, `outcome`?, `error`?, `banked` json? | `hash`; `event_id`; `delivery_id`; `received_at` |
| `enforcements` | `ref`, `effect`, `coop_action_id`?, `policies` json, `decided_by`, `actor`?, `reason`?, `subject`?, `state`?, `appealable` bool, `banked` json?, `event_hashes` json?, `created_at` iso, `reversed_at` iso?, `seq` bigint, `reversed_seq` bigint? | `ref`; `subject` |
| `reports` | `reporter`, `target`, `policy`, `details`, `status`, `coop_report_id`?, `resolution`?, `created_at` iso, `resolved_at` iso? | (`reporter`, `created_at`); (`target`, `status`); **unique** (`reporter`, `target`) `WHERE status IN ('pending', 'submitted')` |
| `appeals` | `enforcement_id`, `user_id`, `reason`, `status`, `created_at` iso, `decided_at` iso? | **unique** `enforcement_id`; `user_id` |
| `notifications` | `seq` bigint, `user_id`, `kind`, `message`, `link`?, `ref`?, `created_at` iso, `read_at` iso? | (`user_id`, `seq`); (`user_id`, `read_at`) |
| `migrations` | `id`, `applied_at` iso | |

The reserved words `by`, `user` and `key` became `decided_by`, `user_id` and `order_key`.

| Type | Postgres | SQLite |
| --- | --- | --- |
| text, json | `text` | `TEXT` |
| iso | `text COLLATE "C"` (string order = time order) | `TEXT` (byte order) |
| bigint, int | `bigint`, `integer` | `INTEGER` |
| bool | `boolean` | `INTEGER` |
| identity (`outbox.pos`) | `bigint GENERATED ALWAYS AS IDENTITY` | `INTEGER PRIMARY KEY AUTOINCREMENT`, with `id` then `TEXT NOT NULL UNIQUE` |

### 3.2 Migrations

**Source.** `{ id: '0001_init', steps: Step[] }`. A `Step` is one of `createTable`, `addColumn`, `dropColumn`, `createIndex`, `dropIndex`, or `raw({ postgres, sqlite })`. On SQLite, `dropColumn` drops the column's indexes first. Core compiles the steps per dialect, prefix and schema. Each migration ends by inserting its id into `migrations`.

**`migrate(storage)` / `tskit migrate --db <url>`** runs in one library transaction:

- *Postgres:* `lock('migrate', '')`, then `CREATE SCHEMA IF NOT EXISTS` (with `schema`), `CREATE TABLE IF NOT EXISTS <migrations>`, and the missing migrations. DDL is transactional, and a concurrent runner waits on the lock and then finds nothing to do.
- *SQLite:* `BEGIN IMMEDIATE`.

**`missingMigrations()`** checks the catalog first (`to_regclass` / `sqlite_master`), so an empty database reads as "all missing". A `<prefix>outbox` without `<prefix>migrations` is a prototype `sqliteStorage` database. Then `migrate` and `ready` throw "prototype tskit tables found: drop the tskit_* tables or use a new database file". The prototype's data is not migrated: the packages are unreleased.

**`tskit migrations sql --dialect postgres|sqlite [--prefix] [--schema] [--since <id>]`** prints the SQL, for apps that apply migrations with Prisma, Drizzle, Knex, Lucid or Flyway. Both routes leave the same `migrations` rows.

### 3.3 Readiness

`ts.ready()` rejects with "missing tskit migrations: …; run `tskit migrate` or apply `tskit migrations sql`" (or the prototype error). Construction stays synchronous.

### 3.4 Coexisting with the app's migration tool

Prisma Migrate and Drizzle Kit treat tables they don't know as drift.

- **Prisma** (multiSchema): use `schema: 'tskit'` and leave it out of `schemas`. In the same schema, `prisma db pull` the tables and mark them `@@ignore`.
- **Drizzle Kit:** `tablesFilter: ['!tskit_*']`, or `schemaFilter` without `tskit`.
- **Kysely, Knex, Lucid** don't diff the schema.

## 4. Multi-instance correctness (Postgres)

### 4.1 Transactions and locks

| Transaction | Locks, taken before any read |
| --- | --- |
| `submit` | `item:<entity>:<id>` |
| outbox claim | `outbox` |
| ledger write (action, dismiss, appeal decision, `recordEnforcement`) | `ref:<refKey>` |
| webhook dispatch (§4.4) | `wh:<hash>`; later, at its ledger step, `ref:<refKey>` |
| migration | `migrate` |

**Library-owned transactions** take their locks in one order: `wh:` before `ref:`, and nothing takes `wh:` after another lock. A 40P01 that the app's own locks cause is retried, except in the dispatch transaction, which answers 500 so that Coop retries.

**Joined transactions** follow the app's order (§2.5), and are never retried by the library.

- `report` and `appeal` dedupe through unique indexes: `insert(…, { onConflict: 'nothing' })` returning false means `TsError('duplicate')`. The outbox row goes in only after a successful insert, in the same transaction.
- Their other read-then-insert checks (an appeal on an enforcement reversed meanwhile, a reporter suspended meanwhile) are best-effort. The unique indexes are the guarantee.

### 4.2 Outbox

**Claim.**

1. Outside a transaction, `dueOutboxHeads(now, 1)`. If nothing is due, stop: an idle poll takes no lock.
2. In a transaction, after `lock('outbox', '')`, read the heads with `dueOutboxHeads(now, batch, key?)` (`batch` default 20). A head is a pending row with `next_attempt_at <= now` and `lease_until < now`, and no pending row of its `order_key` with a lower `pos`.
3. For each head:

   ```sql
   UPDATE … SET claim_token = :t, lease_until = :now + :leaseMs, attempts = attempts + 1
   WHERE id = :id AND status = 'pending' AND claim_token IS NOT DISTINCT FROM :tokenAsRead
     AND next_attempt_at <= :now AND lease_until < :now
   RETURNING id
   ```

   Only returned ids are sent. A late record of an expired lease sets `claim_token = null`, so a claim racing it misses: a delivered row is never re-sent, a parked row never re-parked, and the next row of the key can't overtake.

**Send.** Outside any transaction. `leaseMs` defaults to 60 s, three times the Coop client's 20 s timeout; a `leaseMs` below twice the client timeout is rejected.

**Record.** In a transaction:

1. `update({ id, claimToken: t }, { status, nextAttemptAt, lastError, deliveredAt, claimToken: null, leaseUntil: 0 })`.
   - `attempts` keeps the value the claim set. Today's `#outcome` writes `row.attempts + 1`, and porting that unchanged would count each attempt twice.
2. If the id came back, do the report or appeal bookkeeping in the same transaction. If not, the row belongs to someone else: log it and stop.
3. Events are emitted after commit.
4. A failed record is retried with backoff. If it never succeeds, the lease ends and the row is re-sent (at least once, R7).

`attempts` is incremented at claim, so a row being sent counts as "handed to Coop at least once". That is what `sentRows()` needs (ordered by `pos`), and it replaces the in-process `#sending` set.

**Release.** `ts.drain({ maxMs })` stops claiming when the time is up. It and `ts.close()` release claimed rows they haven't sent: `update({ id, claimToken: t }, { claimToken: null, leaseUntil: 0, attempts: claimed - 1 })`.

### 4.3 Ledger writes

Dispatch order is unchanged:

1. Pre-check.
2. HMA banking.
3. Effects, outside any transaction.
4. Ledger write.
5. Events after commit.

`R3Guard.checkAction` is pure. It takes every ledger row for the item (active and reversed) and the item's latest submission (`lastSent`), read for the pre-check and again under the lock.

The ledger write, after `lock('ref', refKey)`:

- **Action.** Re-run `checkAction` and the `existing` lookup. If the answer is now duplicate or refused, write only the webhook outcome. If `existing` now exists, append `event_hashes` and send no second notice. Otherwise write as today.
- **Dismiss.** Re-read the holds and keep only those still active. Reverse them, and send `released` only if one was reversed. Report resolution updates only `submitted` reports.
- **Appeal decision.** Lock `ref:<enforcement.ref>`, re-read the appeal's status, and write nothing if it was decided meanwhile.
- **Losing body's banked content.** When the re-check refuses or merges a body that banked HMA content, that content is removed from the bank after commit, unless an enforcement references it.

**Residual race.** Effects run before the re-check, so a losing body's effect (including a hold's `undo`) has already run when its write is refused. One process has the same window today. Effects are idempotent state transitions, and the next decision corrects the app's state. Serializing dispatch per item would close the window, but would self-deadlock: an effect calling `ts.submit` or `ts.recordEnforcement` for the same item would wait on its own dispatch's `ref:` lock (§11).

### 4.4 Webhooks: copies of one body, one at a time (R3)

`R3Guard.serialize(hash, run)` holds a lock on the body hash while `run` dispatches the copy. A copy that gets the lock is processed normally:

- the delivery-id dedupe answers a retry of a delivery that already succeeded;
- the ledger's hash duplicate answers a copy whose decision was applied;
- a copy whose earlier copy failed is processed again, since effects are idempotent;
- Ignore copies are processed each time, as sequential Ignores are today.

**SQLite and memory.** An in-process keyed async mutex on `hash`, with one process per database. The waiter rejects after `webhooks.waitMs` and answers 500. The webhook row and ledger writes are separate library transactions, as today.

**Postgres.** One dispatch transaction per delivery (`retry: false`):

1. Take a slot under `webhooks.maxConcurrent` (default 4). Waiting for a slot and for the lock share one deadline, `webhooks.waitMs` (default 20 s, below Coop's 30 s per-attempt timeout). Past it, answer 500.
2. Start the dispatch deadline, `webhooks.dispatchMs` (default 60 s).
3. `lock('wh', hash, { timeoutMs: remaining })` (a `pg_try_advisory_xact_lock` loop, so no session setting outlives it).
4. Delivery-id dedupe, then insert this delivery's `webhook_events` row.
5. Pre-check, then HMA banking. Write `banked` on the row. If `addToBank` resolves only after the deadline (it reads media through the app's `read` hook, with no time limit), its `banked` is written in autocommit onto the row step 7 already committed, so that `bankedByFailedAttempt` reuses it on retry.
6. `savepoint(effects + ledger write)`. The ledger write runs in this transaction under `ref:`. HMA banking (step 5) and effects race the deadline; on expiry they count as an error, and a late effect is harmless (idempotent).
7. On error or expiry (rolled back to the savepoint if one was open), write `error` on the row, keeping `banked`, and commit, so a retry reuses the banked content (`bankedByFailedAttempt`). On success, write `outcome` and commit.

The deadline is enforced in the process, not with `idle_in_transaction_session_timeout`: Postgres would end the session with a FATAL while no query runs, and `pg` emits that as an `error` event that nothing listens to on a checked-out client, so the process crashes. A crashed instance's socket closes, which rolls back and releases `wh:`. Everything since step 4 is lost, including `banked`, so Coop's retry banks the content a second time. Today the same happens if the process dies between banking and recording; here the window runs until commit. The cost of this path is one pool connection per in-flight webhook, bounded by the cap and the deadline.

### 4.5 SQLite

One process and one Kysely instance per database file. Kysely's mutex then serializes every transaction, and `BEGIN IMMEDIATE` makes each library transaction a writer from its start. Several processes or Kysely instances on one file are unsupported. Nothing prevents them, but the docs say so.

### 4.6 Sequence numbers

- **Outbox order** is `pos`, which the item lock makes follow load and commit order (§2.5).
- **`nextSeq()`** stays per process. It is used only by R3 comparisons: the ordering guard, the Ignore version scope, and report resolution "before the next version".
  - It assumes instance clocks agree within ~100 ms. A larger skew can, within that window only, apply a rule hit about an already-ruled version, or treat an Ignore as about the latest version. design.md §3.4 step 5 already accepts the same kind of window.
  - The tolerance is documented, not checked.

## 5. Outbox draining

```ts
outbox?: {
  intervalMs?: number | false;   // poller, default 1000; false = manual: no timers, no after-commit kick
  batch?: number; leaseMs?: number; backoffMs?: number[]; maxAttempts?: number;
  /** Queue mode: a key has work due at `runAt`. Errors are logged; the sweep covers lost jobs. */
  schedule?: (job: { key: string; runAt: number }, opts: { tx?: unknown }) => Promise<void>;
  sweepMs?: number;              // poller interval in queue mode, default 60_000
}
ts.drain({ maxMs? }), ts.outbox.drainKey(key), ts.outbox.kick()
```

There are three ways to drain the outbox:

- **Poll (default).** Every instance runs the claim loop every `intervalMs`. Library-owned commits kick it at once.
- **Manual.** With `intervalMs: false`, nothing runs in the background: a serverless runtime freezes after the response and would leave claimed rows leased. A cron job calls `await ts.drain({ maxMs })` and `await ts.prune()`.
- **Queue.** `schedule` is called for each new row and after each retryable failure (`runAt: nextAttemptAt`):
  - In a joined `submit`, `report` or `appeal`, it is called inside the app's transaction with `{ tx }`, wrapped in `t.savepoint()`. A queue on the same database (pg-boss, graphile-worker) can then enqueue in that transaction. If its SQL fails, the savepoint rolls back only the enqueue: otherwise Postgres would abort the app's transaction, and its `COMMIT` would silently roll back the app's write and the outbox row. The error is logged, and the sweep delivers the row. On single-connection storages it is also bounded by 5 s; a timeout is logged and swallowed the same way.
  - Otherwise it is called after the library's commit, without `tx`, so a retried transaction can't enqueue twice and a job can't run before its row exists.
  - A job that runs before the app's commit finds nothing and ends. A BullMQ app should delay the job; the sweep catches the rest.

  The job calls `await ts.outbox.drainKey(key)`, which claims and sends the key's due heads until none is due. If it throws (database down), the job throws so the queue retries. Backoff after a failed send belongs to the library.

## 6. R3 isolation

Everything that exists only because Coop sends no delivery or decision id and signs no timestamp moves to `packages/core/src/r3/`:

```ts
export interface R3Guard {
  /** Holds the body-hash lock while `run` dispatches (§4.4). */
  /** `tx` is the dispatch transaction on Postgres (webhook row, banked, outcome, error go on it); undefined on SQLite and memory. */
  /** `signal` fires at the dispatch deadline started in §4.4 step 2. */
  serialize(hash: string, run: (tx: StorageTx | undefined, write: LedgerWriter, signal: AbortSignal) => Promise<WebhookResult>): Promise<WebhookResult>;
  /** Pure: duplicate body, replay refusal after reversal, "moderator decision stands". Null to proceed. */
  checkAction(event: ModerationEvent, row: WebhookEventRow, ledger: EnforcementRow[], lastSent: OutboxRow | undefined): { outcome: string; refused?: string } | null;
  ignoreScope(event: ModerationEvent, refKey: string, tx?: StorageTx): Promise<{ version: number; next: number } | null>;
  bankedByFailedAttempt(row: WebhookEventRow, refKey: string): Promise<EnforcementRow['banked']>;
  runAsEffect<R>(fn: () => R): R;   // AsyncLocalStorage mark for byEffect
  isEffect(): boolean;
}
/** Runs a ledger write: inside the dispatch transaction's savepoint (Postgres), or in a new library transaction (SQLite, memory). */
type LedgerWriter = <R>(fn: (tx: StorageTx) => Promise<R>) => Promise<R>;
```

The ported logic keeps its decisions, outcome strings and events. Today's webhook, trust-safety and delivery tests are the specification, ported to `await`, with two exceptions:

- the tests in which a concurrent copy got the first copy's answer now expect it to be processed after the first;
- `checkAction` is pure, so that it can run under the lock.

| R3 code | Lines |
| --- | --- |
| Ported: hash duplicate, rule replay refusal, "moderator decision stands" | ~20 |
| Ported: Ignore version scope (`#olderVersion`, `#isVersion`, the filters in `#applyDismiss`, `#resolveReports(before)`) | ~45 |
| Ported: `sameItemVersion` and `comparable` (the send-side field coercion stays in `items.ts`) | ~33 |
| Ported: `sentRows`/`lastSent`, `#bankedByFailedAttempt`, `seqOf`, `reversedSeqOf`, `nextSeq`, `eventIdFor`, the effect mark | ~55 |
| **Ported total** | **~153** |
| Copy serialization: an in-process keyed mutex (it replaces `#inFlight`, ~20) and the Postgres dispatch transaction (slot, deadline, `wh:` lock, savepoint) | ~30 |
| New: re-running the R3 guards under the ref lock | ~10 |
| **R3 total** | **~195** |

The re-check of `existing` and dismiss holds and the losing-bank cleanup are concurrency fixes that stay after R3, so they aren't counted.

R3-only columns, dropped later with `dropColumn`: `enforcements.event_hashes`, `seq`, `reversed_seq`; `outbox.seq`, `by_effect`; `webhook_events.hash`. After R3 is fixed:

- copy serialization becomes a unique index on `delivery_id` (`ON CONFLICT DO NOTHING`);
- the Postgres dispatch transaction goes back to separate ledger transactions;
- the ledger orders decisions by Coop's own time.

## 7. API changes, deletions, and notes for app developers

Deleted:

- `storage-sqlite.ts` and `sqliteStorage`.
- From `storage.ts`: `StorageBusyError`, `assertTimeout`, `whenIdle`, `whenIdleThen`, `Storage.busy`.
- From the outbox: `busyTimeoutMs`, the `#record` wait loop, the `#sending` set, the idle-checked `#due`.
- From `TrustSafety`: `busyTimeoutMs` and its validation, the `#write` idle wrapper, the idle wait in `#runEffect`, the `#inFlight` answer sharing, and `submit`'s refusal of async loaders.
- The busy-connection cases in `delivery.test.ts`.
- In design.md, §3.6's synchronous contract and the two §7 rows. §3.6 carries a pointer for now; the text is removed with the implementation.

Migration notes (all breaking; the packages are unreleased):

- **Storage.** `sqliteStorage(db)` becomes `kyselyStorage(db)`, with the app's own Kysely instance. For SQLite, build it as `new Kysely({ dialect: new SqliteDialect({ database: nodeSqlite(new DatabaseSync(path)) }) })`, with one process per file. Run `migrate` or `tskit migrate`, then `await ts.ready()` before serving. Prototype `tskit_*` tables must be dropped.
- **Submitting.** `await ts.in(tx).submit(ref)` (or `ts.submit(ref, data?, { tx })`) inside `db.transaction().execute(async (tx) => …)`, after the app's write. Inside a transaction, pass `tx` to every `ts` call. A joined `submit` needs READ COMMITTED (the Postgres default); `report`, `appeal` and `recordEnforcement` also accept SERIALIZABLE.
- **Hooks.** `load`, `relations.thread`/`byCreator`, `canReport`, `canView` and `describe` get `{ tx }` as their last argument, and must query through it when it is set.
- **Async methods.** These now return promises and take `{ tx }`: `status`, `me`, `isActive`, `enforcementsFor`, `enforcement`, `reportsBy`, `inbox(user, { tx })`, `notify`, `webhookEvents`, `canView`, `load`, `ownerOf`, `recordEnforcement`, `report`, `appeal`, `submit`, `outbox.pending`/`parked`. `requireActive` and the router handlers are async.
- **Options.** `outbox.autoStart: false` becomes `outbox.intervalMs: false`. `busyTimeoutMs` throws `ConfigError`.
- **CLI.** `--db` / `TSKIT_DB` take `postgres://…` or a SQLite path; the CLI imports `pg` from the app's `node_modules`.

## 8. Example apps

**Forum: Postgres through Kysely and `pg`.**

- `DATABASE_URL` defaults to `postgres://postgres:postgres123@localhost:5432/tskit_forum`, a separate database on the Postgres container Coop's compose file starts. Coop's databases are not touched.
- Startup creates the forum tables, runs `migrate`, and awaits `ts.ready()` before `listen`.
- Routes are async and use `db.transaction().execute` with `ts.in(tx)`. Hooks use `tx ?? db`.
- E2E: the `webServer` command runs `node scripts/reset-db.js && node src/server.js` with `…/tskit_forum_e2e`. `reset-db.js` refuses any database name that doesn't start with `tskit_`.
- Two-process scenario: a second process on port 4101 with the same database; Coop's webhooks go to 4100.
  1. A user posts and reports through 4101.
  2. The moderator decides in Coop.
  3. The removal and the notification show on 4101, and an appeal filed through 4101 is decided once.

**Photos: SQLite through Kysely with `nodeSqlite`** (WAL, `foreign_keys`). `tx(db, fn)` becomes `db.transaction().execute`, the upload route passes `{ tx }`, and startup awaits `ts.ready()`. E2E keeps `rm -rf .data/e2e`.

Forum must pass 12/12 (with the two-process scenario) and photos 11/11, with and without the R1 Coop prototype. `doctor` and `webhooks replay` take `--db`.

## 9. Dependencies

| Package | Version | Where | License | Why |
| --- | --- | --- | --- | --- |
| kysely | ^0.29.9 (0.29 only; widened after testing each minor) | peer and dev of `@tskit/kysely`; both examples | MIT, no dependencies | first adapter |
| pg | ^8.23.1 | forum; root dev; optional peer of `@tskit/cli` | MIT; transitive: pg-pool, pg-protocol, pg-types, pg-connection-string, pgpass, postgres-array/bytea/date/interval, xtend (MIT), pg-int8, split2 (ISC), pg-cloudflare (MIT, optional) | Kysely's Postgres dialect |
| @types/pg | ^8.23.1 | root dev | MIT | `pg` ships no types |

No SQLite driver is added. Every addition needs mark's approval before installing.

## 10. Test plan

**Adapter suite.** An internal suite in `packages/kysely/test/` runs against memory (behaviour only), Kysely+`nodeSqlite` on a temporary file, and Kysely+`pg`. It is exported for other adapters only once a second adapter exists. The Postgres run uses `TSKIT_TEST_PG_URL`, a fresh `tskit_test_<random>` database, and `pnpm test:pg`, which must pass before merge; plain `pnpm test` says Postgres was skipped. It covers:

- **Queries:** every `Cond` form; `orderBy`, `desc`, `limit`, `columns`; JSON, booleans, `null` and `seq` > 2^32 round-trips; case-sensitive ids; ISO range comparison; `update`/`delete` return values, and batched `delete`.
- **Inserts:** `onConflict: 'nothing'` on both unique indexes (a resolved report doesn't block a new one).
- **Transactions:**
  - commit and rollback, and `savepoint` rollback;
  - `join` with `Transaction`, `ControlledTransaction`, the library's own handle, and a non-transaction handle (throws);
  - isolation (Postgres): joined `submit` under REPEATABLE READ or SERIALIZABLE throws; joined `report` under SERIALIZABLE works and under REPEATABLE READ throws;
  - retry on injected 40001/40P01: 3 attempts, the third failure surfaced.
- **Plugins.** An app Kysely with `CamelCasePlugin`: hooks inside library-owned transactions (Postgres and SQLite) read camelCase fields, and library rows round-trip.
- **Locks:** mutual exclusion with barriers; `timeoutMs` throws `LockTimeout` and leaves no session setting behind; kinds with the same key don't collide (Postgres).
- **Outbox:** `dueOutboxHeads` selects heads by `pos`.
- **Migrations:**
  - concurrent `migrate()` on a fresh database (Postgres);
  - `missingMigrations()` on an empty database;
  - the prototype error;
  - `tablePrefix` and `schema`;
  - `dropColumn` of an indexed column on SQLite;
  - a `migrations sql` snapshot per dialect.
- **Dialect detection** through `getExecutor()`, pinned for the installed Kysely; PGlite rejected.

**Ported tests.** `trust-safety`, `webhook`, `delivery` and `outbox` are ported to `await` and run on memory, SQLite and Postgres. That includes `delivery.test.ts`'s retry-reuses-banked-content case, which must pass on Postgres through the savepoint. The busy tests are deleted, and the shared-answer copy tests are rewritten as in §6.

**Transactions and `{ tx }`:**

- `submit` in a rolled-back transaction leaves no row; in a committed one, the row is delivered by the next poll or `kick()`.
- The loader sees the uncommitted row (Postgres).
- A method, `drain` or `drainKey` called before `ready()` throws "call await ts.ready() first", and no poller runs. `ready()` after a failed check succeeds once the app has migrated. The first call after startup can be `submit(…, { tx })` inside an app transaction on SQLite.
- On SQLite and memory, `submit`, `report` and `isActive` without `tx` inside an open app transaction reject within the timeout, and the app's transaction still commits.
- A loader that queries `db` instead of `tx` rejects with the hook error, inside a library transaction and inside a joined app transaction (which rolls back). The database stays usable.
- A joined duplicate report under READ COMMITTED answers `duplicate` without aborting the app's transaction.
- `ts.in(tx)` forwards `tx` to every bound method.

**Multi-instance (Postgres only).** Two `TrustSafety` instances on one database. Interleavings are forced with barriers through an injected `testHooks` option (`afterLoad`, `beforeInsert`, `afterClaimRead`, `beforeRecord`, `afterBank`, `afterEffects`, `beforeLedgerTx`); no random latency or sleeps.

- **Submit order.** Two submits of one item, with and without `tx`, interleaved around the commit: the version sent last is the one committed last. With REPEATABLE READ or SERIALIZABLE, the joined submit throws.
- **Claims.** 10 keys with 20 rows each: every row is sent once, each key in `pos` order.
- **Claim against record.** A late record lands between a claim's read and its `UPDATE`: no re-send, no second `outbox.parked`, no overtaking.
- **Lease expiry.** An instance is held at `beforeRecord` past its lease. The other re-sends the row once, and the first one's record is fenced off.
- **Copies of one body.**
  - The same body on both instances: the second is processed after the first and answers `duplicate`.
  - The first copy fails after banking: the second copy reuses the banked content.
  - `addToBank` resolves after the dispatch deadline: its id is written onto the committed row, and the retry reuses it.
  - A different delivery id goes through the ledger.
  - The holder runs in a child process that is killed mid-dispatch: the waiter processes the copy.
  - A hung effect: the dispatch deadline rolls back to the savepoint, records the error, answers 500, and releases `wh:`.
  - The slot and lock deadline answers 500.
- **Different bodies for one item**, held at `beforeLedgerTx` (two rule hits; a rule hit and a moderator decision; two Ignores; an Ignore and an accepted appeal): one enforcement, one notice, holds reversed once, the loser's banked content removed.
- **Reports and appeals.** Two concurrent reports: one 201 and one `duplicate`. An appeal decided concurrently is decided once.
- **Clocks.** With an injected 5 s clock offset, outbox order still follows `pos`.

**Queue hook.** A fake queue checks:

- the app's `tx` when joined; a `schedule` that issues failing SQL on it is rolled back to its savepoint, and the app's commit still persists the app row and the outbox row;
- after commit for library-owned rows, exactly once across a retried transaction;
- errors logged and swallowed, with the row delivered by the sweep;
- `drainKey` loops through every due head, and throws when the database is down;
- a retry is scheduled at `nextAttemptAt`;
- `drain({ maxMs })` and `close()` release unsent claims.

**E2E.** Forum on Postgres (12/12) and photos on SQLite (11/11), with and without the R1 prototype, plus `doctor --db` against both.

## 11. Open questions

1. **Queue mode** keeps the library table, which differs from the brief (§1). The owner has to sign off.
2. **Serializing dispatch per item.** No: it would self-deadlock through effects that call `ts` for the same item (§4.3). The residual race stays documented.
3. **Effects inside the ledger transaction (`ctx.tx`).** No, for the same reason and the lock-holding cost in §1.

## 12. Adding MySQL later

The known traps:

- REPEATABLE READ is the default, and InnoDB takes its snapshot at the first plain read.
- `INSERT … ON DUPLICATE KEY UPDATE` takes gap and next-key locks.
- DDL commits implicitly, so migrations need `GET_LOCK` and a single runner.
- There is no `RETURNING`: fences need `ROW_COUNT()` with `CLIENT_FOUND_ROWS` semantics.
- Indexed text is limited to `varchar(≤768)` in `utf8mb4`, and composite keys to 3072 bytes.
- `utf8mb4_bin` is needed for case-sensitive ids and byte-ordered ISO strings.
- There are no partial indexes, so open reports need a generated `open_key` column.
- Locks are `GET_LOCK`, which is session-scoped, not transaction-scoped.
- The retry codes are 1213 and 1205.
- Testing needs `mysql2` and a `mysql:8.4` conformance run.
