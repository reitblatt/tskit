# Design revision: storage

Status: proposed, 2026-12-09 (revision 2, after review round 1). Supersedes [design.md](design.md) §3.6 and the two §7 rows on synchronous storage. Everything else in design.md stands.

The prototype's storage is a synchronous adapter over `node:sqlite`, so that `ts.submit()` could write its outbox row inside the app's own `BEGIN … COMMIT` on a shared connection. That is what `busy()`, `whenIdle`, `whenIdleThen`, `StorageBusyError` and `busyTimeoutMs` exist for. Real apps run Postgres (or MySQL) through Kysely, Prisma, Drizzle, Knex or Lucid. These are all async, often run as several instances, and sometimes come with a job queue. This revision makes storage async, passes the app's transaction explicitly, and makes the outbox and webhook handling correct across instances.

Supported and tested dialects: Postgres, and SQLite through Kysely. MySQL is out of scope for this revision (§12).

## 1. Decisions

| Decision | Why |
| --- | --- |
| `Storage` is async. Core ships `sqlStorage(executor)`, which generates its own SQL for Postgres and SQLite, and `memoryStorage()` | One SQL implementation is tested against both dialects. An ORM adapter is a small executor per driver: run a statement, open a transaction (§2.2) |
| First adapter: `@tskit/kysely`, `kyselyStorage(db)`, with `kysely` as a peer dependency | Kysely is the first target. Core stays free of dependencies, like the Express and HMA plugins |
| `node:sqlite` stays only behind Kysely's `SqliteDialect`, through a 25-line shim `nodeSqlite(DatabaseSync)` in `@tskit/kysely`. There is no raw `node:sqlite` adapter | Kysely puts a mutex around the single SQLite connection, so transactions don't interleave. A raw adapter would need the `busy()` machinery again. The shim avoids `better-sqlite3`, which has a native build and an install script |
| The transaction is explicit: `ts.submit(ref, data, { tx })`. `report`, `appeal` and `recordEnforcement` take `{ tx }` too | "Saved" then implies "will reach Coop" without any ambient-connection tricks |
| Loaders get the transaction: `load.post(id, { tx })` | On Postgres, a loader on another connection can't see the app's uncommitted row. On SQLite it would deadlock on the connection mutex |
| Without `{ tx }`, a library call runs in a transaction of its own and commits before it returns | This is the natural behaviour for apps without transactions, and for effects |
| Library-owned transactions run at READ COMMITTED and are retried (3 attempts) on serialization failure, deadlock or `SQLITE_BUSY`. A joined app transaction must be READ COMMITTED; on Postgres the adapter checks and throws otherwise | Lock-then-read only works when each statement sees the latest commits. A server default of REPEATABLE READ would turn contended claims into errors |
| Duplicate reports and appeals are refused by unique indexes (`INSERT … ON CONFLICT DO NOTHING`), not by read-then-insert | A natural key exists, and it holds under any interleaving, inside the app's transaction too, without aborting it |
| Effects run outside library transactions and get no `tx`, as today. They must be idempotent and run at least once | A transaction held across app code invites deadlocks on single-connection SQLite and keeps locks during the app's I/O. The idempotency contract already covers a retry after a crash |
| One lock primitive, `tx.lock(name)`: `UPDATE tskit_locks SET n = n + 1 WHERE bucket = ?` on rows the migration pre-seeds. Fixed names have their own buckets 0–15; other names hash into 16–1039 | It is the same statement on both dialects and never inserts, so concurrent first use can't race. A hash collision can't put an app transaction in the way of the outbox |
| The outbox is ordered by a database-assigned `pos` (identity column), not by the per-process clock | Per-key delivery order must not depend on instance clocks: that is correctness, not R3 |
| Outbox rows are claimed with a lease (`lease_until`, `claim_token`). The outcome is recorded only if the claim token still matches (`RETURNING id`) | A crashed instance's rows are re-sent after the lease ends, and a late outcome can't overwrite a newer attempt. Delivery stays at least once (R7) |
| Copies of one webhook body are serialized across instances by a lease on the copy's own `webhook_events` row, fenced by a lease owner | It keeps today's "copies of one body one at a time" rule behind a load balancer, without a new table, and a holder that lost its lease can't write the ledger |
| Ledger writes re-check the R3 guards and the "existing enforcement" lookup under `lock('ref:<refKey>')` | Two different bodies for one item on two instances could otherwise both pass the checks and both insert |
| **Different from the brief:** queue mode still writes every outbox row to the library table; the queue only replaces the poller as the trigger (`schedule(job, { tx })`) | (1) Report and appeal status follow delivery (`pending` → `submitted`/`failed`) and must commit with the outbox outcome. (2) `doctor`, `ts.outbox.parked()` and the backoff and park rules need one place where rows and their errors live, whatever queue runs them. (3) Leases fence duplicate sends. (4) R3: the ordering guard and Ignore version matching read the item's version history from the outbox. Reasons 1–3 stay after R3 is fixed. Needs mark's sign-off |
| Schema: versioned migrations generated per dialect from one definition in core. `migrate(storage)` and `tskit migrate` apply them; `tskit migrations sql` prints them for other migration tools. `ts.ready()` checks the schema | Apps keep their own migration tool; the library never runs DDL on its own at startup |
| Columns are snake_case, with `tskit_` as the default table prefix (`tablePrefix`). The reserved words `by`, `user` and `key` become `decided_by`, `user_id` and `order_key` | Operators can query the tables without quoting identifiers |
| R3's `seq` stays as `nextSeq()` (wall clock × 1000, monotonic within one process), with a documented clock tolerance (§4.5) | It only orders decisions against submissions for R3 guards, where events are seconds apart |
| The R3 workaround code moves unchanged into `packages/core/src/r3/` behind one interface (§6) | So it can be deleted once Coop signs a delivery id and a timestamp |
| Forum moves to Postgres (database `tskit_forum` on the local Postgres at `localhost:5432`). Photos moves to Kysely on SQLite | Both dialects are exercised E2E. Postgres also covers the separate-connection case that SQLite can't show |

## 2. Interfaces

### 2.1 `Storage` (core)

```ts
export type Cond<V> = V | null | { lt: V } | { lte: V } | { gt: V } | { gte: V } | { in: readonly V[] };
export type Where<R> = { [K in keyof R]?: Cond<NonNullable<R[K]>> };   // AND of all keys; null = IS NULL
export interface FindOptions<R> {
  orderBy?: keyof R & string;
  desc?: boolean;
  limit?: number;
  columns?: (keyof R & string)[];   // projection; the outbox scan avoids loading payloads
}

export interface StorageOps {
  /** With `onConflict: 'nothing'`, returns false instead of inserting when a unique index already has the row. */
  insert<T extends TableName>(table: T, row: Tables[T], opts?: { onConflict?: 'nothing' }): Promise<boolean>;
  get<T extends TableName>(table: T, id: string): Promise<Tables[T] | undefined>;
  find<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: FindOptions<Tables[T]>): Promise<Tables[T][]>;
  count<T extends TableName>(table: T, where: Where<Tables[T]>): Promise<number>;
  /** Returns the ids of the rows changed (`RETURNING id`). `where` must not be empty. */
  update<T extends TableName>(table: T, where: Where<Tables[T]>, patch: Partial<Tables[T]>): Promise<string[]>;
  /** Deletes up to `limit` rows (default 1000) and returns how many; prune loops until 0. */
  delete<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: { limit?: number }): Promise<number>;
  /** Pending outbox rows that are first by `pos` in their order_key, due, and not leased. Optionally for one key. */
  dueOutboxHeads(now: number, limit: number, key?: string): Promise<OutboxRow[]>;
}

export interface StorageTx extends StorageOps {
  /** Serializes with every other transaction that locks the same name, until commit or rollback. */
  lock(name: string): Promise<void>;
  /** The executor's transaction handle, e.g. a Kysely `Transaction`; passed to `schedule()` (§5). */
  readonly handle: unknown;
}

export interface Storage<Tx = unknown> extends StorageOps {
  /**
   * Runs `fn` in a new READ COMMITTED transaction, retried up to 3 times on serialization failure,
   * deadlock or SQLITE_BUSY (so `fn` must only touch the database). With `join` (an app
   * transaction handle) it runs inside that transaction once, with no retry, commit or rollback.
   * A `join` that isn't a transaction handle of this storage, or (Postgres) isn't READ COMMITTED,
   * throws.
   */
  transaction<R>(fn: (tx: StorageTx) => Promise<R>, opts?: { join?: Tx }): Promise<R>;
  /** Applies pending library migrations; returns the ids applied. */
  migrate(): Promise<string[]>;
  /** Migration ids this version needs that the database doesn't have. Throws on prototype tables (§3). */
  missingMigrations(): Promise<string[]>;
}
```

`StorageOps` on `Storage` itself runs each statement in autocommit. `Tables` keeps today's row types, with these additions: the outbox gets `pos`, `leaseUntil` and `claimToken`, and webhook events get `leaseOwner` and `leaseUntil` (§3). The SQL implementation maps camelCase fields to snake_case columns.

### 2.2 `SqlExecutor` and `sqlStorage` (core)

```ts
export type SqlDialect = 'postgres' | 'sqlite';
export interface SqlExecutor<Tx = unknown> {
  readonly dialect: SqlDialect;
  /** `$1, $2…` or `?`. Default: `$n` for Postgres, `?` for SQLite. Knex and Lucid use `?` on Postgres too. */
  readonly placeholders?: 'dollar' | 'question';
  /** When false (single-connection SQLite, PGlite), an autocommit call can't run while a transaction holds the connection. */
  readonly multipleConnections: boolean;
  /** One statement. Returns the rows of a SELECT or `RETURNING`, else []. Runs on `tx` when given. */
  query(sql: string, params: unknown[], opts?: { tx?: Tx; signal?: AbortSignal }): Promise<Record<string, unknown>[]>;
  transaction<R>(fn: (tx: Tx) => Promise<R>, opts: { isolation: 'read committed' }): Promise<R>;
  isTransaction(handle: unknown): handle is Tx;
  /** Postgres: `SHOW transaction_isolation` on the handle. */
  isolationOf?(tx: Tx): Promise<string>;
  /** Maps a driver error to a retryable class, or null. */
  classify(e: unknown): 'serialization' | 'deadlock' | 'busy' | null;
}
export function sqlStorage<Tx>(executor: SqlExecutor<Tx>, opts?: { tablePrefix?: string }): Storage<Tx>;
```

How `sqlStorage` writes its SQL:

- **Results.** It never needs an affected-row count. Updates and deletes that report what they changed use `RETURNING id` (Postgres; SQLite 3.35+, and `node:sqlite` ships 3.54), and inserts with `onConflict: 'nothing'` use `ON CONFLICT DO NOTHING RETURNING id`. So drivers that don't report affected rows for raw statements (Knex on SQLite) work.
- **Identifiers.** Every table name goes through one qualifier function, `qualify(table)`, which today adds the prefix and quotes. A Postgres schema option would only change that function.
- **Values.** JSON is stored as text. Booleans are `true`/`false` on Postgres and `1`/`0` on SQLite (`node:sqlite` can't bind booleans). Bigints are decoded with `Number()`, because `pg` returns `int8` as a string; values stay below 2^53.
- **Locks.** `lock(name)` runs `UPDATE <prefix>locks SET n = n + 1 WHERE bucket = $1`. The fixed names `outbox` and `migrate` have buckets 0 and 1, and 2–15 are reserved. Any other name goes to `16 + fnv1a(name) % 1024`. On Postgres it must be the first statement in its transaction (READ COMMITTED takes a fresh snapshot per statement, so later reads see the previous holder's commits). On SQLite it is a write, so it takes the database write lock.

Executors for other drivers are small but not identical: one per driver, not one per ORM. Only Kysely and memory ship now.

- **Prisma:** `query = (sql, p, { tx }) => (tx ?? prisma).$queryRawUnsafe(sql, ...p)`. Every statement that returns something uses `RETURNING`, so `$queryRawUnsafe` covers all of them. Its interactive `$transaction` takes an `isolationLevel`.
- **Knex and Lucid:** `placeholders: 'question'`, through `.raw(sql, params)`. The result shape differs per dialect (`rows` on `pg`, an array on SQLite).
- **Drizzle:** `sql.raw` takes no parameters, so the executor goes through the underlying driver client (`pg` `Pool`, `better-sqlite3`, …) and Drizzle's transaction object for `tx`.

### 2.3 `@tskit/kysely`

```ts
export function kyselyStorage(db: Kysely<any>, opts?: { tablePrefix?: string; dialect?: SqlDialect }): Storage<Transaction<any>>;
export function nodeSqlite(db: DatabaseSync): SqliteDatabase;   // for `new SqliteDialect({ database: nodeSqlite(db) })`
```

- **`query`** runs `(tx ?? db).withoutPlugins().executeQuery(CompiledQuery.raw(sql, params), { signal })`. `withoutPlugins()` stops an app's `CamelCasePlugin` from rewriting the result rows.
- **`transaction`** runs `db.withoutPlugins().transaction().setIsolationLevel('read committed').execute(fn)` on Postgres, and `transaction().execute(fn)` on SQLite, which is serializable by construction.
- **`isTransaction(h)`** checks `h?.isTransaction === true`, so `Transaction` and `ControlledTransaction` pass, and the root `db` passed as `tx` throws.
- **Dialect** comes from `db.getExecutor().adapter instanceof PostgresAdapter | SqliteAdapter`, using the app's own copy of Kysely (a peer dependency). `opts.dialect` overrides it for wrapped adapters.
- **Connections.** `multipleConnections` is `adapter.supportsMultipleConnections !== false`.
- **`classify`** maps Postgres 40001 and 40P01, and SQLite 5 and 517 (`SQLITE_BUSY`, `SQLITE_BUSY_SNAPSHOT`).
- **`nodeSqlite`** adapts `StatementSync` to Kysely's `SqliteDatabase`: `reader` is `stmt.columns().length > 0` (true for `RETURNING`), and `all`, `run` and `iterate` spread the parameter array. The app sets `PRAGMA journal_mode = WAL` and `busy_timeout`.

### 2.4 `memoryStorage()`

Each transaction works on a copy of the tables and swaps it in on commit. A single async mutex runs one transaction at a time, and an autocommit write waits for it. `lock()` does nothing. `join` takes a handle that `memoryStorage().transaction()` created. Unique indexes from §3 are enforced.

The global mutex means memory storage cannot show races. It is for unit tests of behaviour, and doesn't count as multi-instance coverage (§10).

### 2.5 Transaction model

```ts
await db.transaction().execute(async (tx) => {
  await tx.updateTable('posts').set(edit).where('id', '=', id).execute();   // the app's write first
  await ts.submit(ts.ref('post', id), undefined, { tx });                    // loader runs with { tx }; or pass the data
});
```

`submit(ref, data?, { tx }?) → Promise<OutboxRow>`:

1. Check the entity.
2. Load the data, `data ?? await load[entity](id, { tx })`. If nothing loads, throw `TsError('not_found')`.
3. Map the data with `toCoopItem`.
4. `storage.transaction(async (t) => { insert outbox row; await schedule?.(job, { tx: t.handle }) }, { join: tx })`.
5. Without `tx`, kick the outbox at once. With `tx`, the row is sent by the next poll after the commit (`intervalMs`, 1 s by default), or straight away if the app calls `ts.outbox.kick()` after committing.

A rejection inside the app's transaction callback rolls the app's write back, so a failed `submit` leaves neither the app row nor the outbox row.

**Ordering.** Call `submit` after the app's own write to the item row, in the same transaction. The app's row lock then orders two edits of one item, and the second edit's outbox row gets the higher `pos`.

**No `tx` given.** The library commits its own transaction. The outbox row is saved even if the app's later write fails, so Coop may then get a version the app never kept. The next submit corrects it.

**Pitfalls.**

- *Single connection (SQLite).* A library call without `{ tx }` while the app's Kysely transaction is open would wait forever for the connection mutex that transaction holds. On single-connection executors, autocommit library calls pass `AbortSignal.timeout(5000)`. Kysely 0.29 abandons the mutex wait (`RuntimeDriver.acquireConnection`, `waitOrAbort`), and the call rejects with "a transaction holds the only database connection: pass { tx } to ts.…". The poller and webhooks treat that as a retryable failure.
- *Connection pool (Postgres).* The same call goes to another pool connection, so it doesn't deadlock, but it isn't atomic with the app's write. If many request transactions do it at once, each holds one connection and waits for a second, which can exhaust the pool (`pg` default: 10). This is documented; Kysely doesn't expose the pool, so the library can't detect it.

**Effects.** `ts.submit()` inside an effect handler, without `tx`, works as above. The `byEffect` mark still comes from `AsyncLocalStorage` (R3, §6).

**Readiness.** Every public method that touches storage, `handleWebhook` included, first awaits a memoized `ts.ready()`. A missing migration fails every such call with a message naming the command to run (§3), with or without Express.

## 3. Schema and migrations

Each table is `qualify(name)`, which is `<prefix><name>` (the prefix defaults to `tskit_`). Every table has a primary key `id varchar(64)` except where noted.

| Table | Columns (beyond `id`) | Indexes |
| --- | --- | --- |
| `outbox` | `pos` identity, `seq` bigint, `kind` str, `order_key` str, `ref_id` str?, `payload` json, `status` str, `attempts` int, `next_attempt_at` bigint, `lease_until` bigint default 0, `claim_token` str?, `last_error` text?, `created_at` iso, `delivered_at` iso?, `by_effect` bool | unique `pos`; (`status`, `order_key`, `pos`); (`order_key`, `pos`); (`status`, `delivered_at`) |
| `webhook_events` | `event_id` str, `hash` char(64), `delivery_id` str?, `kind` str, `ref` str?, `body` text, `signature` text?, `received_at` bigint, `processed_at` bigint?, `outcome` text?, `error` text?, `banked` json?, `lease_owner` str?, `lease_until` bigint default 0 | (`hash`, `lease_until`); `event_id`; `delivery_id`; `received_at` |
| `enforcements` | `ref`, `effect`, `coop_action_id`?, `policies` json, `decided_by`, `actor`?, `reason` text?, `subject`?, `state`?, `appealable` bool, `banked` json?, `event_hashes` json?, `created_at` iso, `reversed_at` iso?, `seq` bigint, `reversed_seq` bigint? | (`ref`, `reversed_at`); `subject` |
| `reports` | `reporter`, `target`, `policy`, `details` text, `status`, `coop_report_id`?, `resolution`?, `created_at` iso, `resolved_at` iso? | (`reporter`, `created_at`); (`target`, `status`); **unique** (`reporter`, `target`) `WHERE status IN ('pending', 'submitted')` |
| `appeals` | `enforcement_id`, `user_id`, `reason` text, `status`, `created_at` iso, `decided_at` iso? | **unique** `enforcement_id`; `user_id` |
| `notifications` | `seq` bigint, `user_id`, `kind`, `message` text, `link` text?, `ref`?, `created_at` iso, `read_at` iso? | (`user_id`, `seq`); (`user_id`, `read_at`) |
| `locks` | `bucket` int (primary key, no `id`), `n` bigint; 1040 rows seeded by the migration | |
| `migrations` | `id` str, `applied_at` iso | |

Column types by dialect:

| Type | Postgres | SQLite |
| --- | --- | --- |
| str, text, json | `text` | `TEXT` |
| iso | `text COLLATE "C"` | `TEXT` |
| bigint, int | `bigint`, `integer` | `INTEGER` |
| bool | `boolean` | `INTEGER` |
| identity (`outbox.pos`) | `bigint GENERATED ALWAYS AS IDENTITY` | `INTEGER PRIMARY KEY AUTOINCREMENT`, with `id` then `TEXT NOT NULL UNIQUE` |

Timestamps stay ISO strings, as today. The `C` collation makes string comparison match time order on Postgres (pruning compares `delivered_at`); SQLite compares bytes. Both dialects support the partial unique index on reports.

**Source.** Migrations are a list of `{ id: '0001_init', steps: Step[] }`, where `Step` is one of `createTable`, `addColumn`, `createIndex` or `seedLocks`. Core compiles them to DDL per dialect and prefix. Each migration ends by inserting its id into `migrations`.

**`migrate(storage)` / `tskit migrate --db <url>`.** Concurrent runs on a fresh database are safe, and the examples call it at startup:

- *Postgres:* one transaction. Its first statement is `SELECT pg_advisory_xact_lock(hashtext('<prefix>migrate'))`, then `CREATE TABLE IF NOT EXISTS <prefix>migrations`, then the missing migrations (DDL is transactional). A second runner waits on the advisory lock and then finds nothing missing.
- *SQLite:* one transaction whose first statement is `CREATE TABLE IF NOT EXISTS <prefix>migrations`. A second process gets `SQLITE_BUSY` and is retried (§2.1), then finds nothing missing. Within one process, Kysely's mutex serializes the runs.

**`missingMigrations()`.** It checks the catalog first (`to_regclass` on Postgres, `sqlite_master` on SQLite), so a missing `migrations` table means "all missing", not a driver error. A `<prefix>outbox` table without a `<prefix>migrations` table means prototype tables from `sqliteStorage`. Then both `migrate` and `ready` throw "prototype tskit tables found (tskit_outbox without tskit_migrations): drop the tskit_* tables or use a new database file". The prototype's data is not migrated: the packages are unreleased.

**`tskit migrations sql --dialect postgres|sqlite [--prefix tskit_] [--since 0001_init]`.** Prints the SQL, without the advisory lock, to commit into Prisma, Drizzle, Knex, Lucid or Flyway migrations. Both routes leave the same `migrations` rows, so a database migrated either way passes `ts.ready()`.

**`ts.ready()`.** Rejects with "missing tskit migrations: …; run `tskit migrate` or apply `tskit migrations sql`". Construction stays synchronous.

## 4. Multi-instance correctness

### 4.1 Transactions, isolation, locks

Library-owned transactions run at READ COMMITTED and are retried up to three times, with 20–100 ms jitter, on `serialization`, `deadlock` or `busy`. Their callbacks only touch the database, so a retry is safe.

Joined transactions are the app's. They are never retried, and must be READ COMMITTED: on the first joined call per handle, the Postgres adapter runs `SHOW transaction_isolation` (cached in a `WeakMap`) and throws "tskit needs READ COMMITTED in a joined transaction (got repeatable read)". Joined calls take no locks. Under REPEATABLE READ, a concurrent duplicate would surface as a serialization failure of the app's transaction instead of a `duplicate` answer, and read-then-insert checks (an appeal on an enforcement reversed meanwhile) would read a stale snapshot.

Locks, each the first statement of its transaction:

| Transaction | Lock |
| --- | --- |
| outbox claim | `outbox` (bucket 0) |
| ledger write for a decision (action, dismiss, appeal decision) | `ref:<refKey>` |
| webhook lease acquire | `wh:<hash>` |

The only other row lock a library transaction takes is the webhook fence (§4.3), which is the second statement of the ledger transaction. Lock order is therefore always a bucket first, then at most one `webhook_events` row. A deadlock is still possible through a hash collision between two buckets' users, and is then retried. Each lock `UPDATE` leaves a dead tuple on Postgres; these are HOT updates of a 1040-row table, which autovacuum keeps small.

Dedupe through a natural key instead of locks:

- **report:** `insert(reports, row, { onConflict: 'nothing' })` against the partial unique index. `false` → `TsError('duplicate')`.
- **appeal:** the same against unique `enforcement_id`.
- The outbox row for a report or appeal is inserted only if that insert succeeded, in the same transaction. Neither call aborts a joined app transaction on a duplicate.

### 4.2 Outbox

**Claim.** A claim takes up to `batch` rows (default 20), optionally for one key:

1. Outside a transaction, `dueOutboxHeads(now, 1)`. If nothing is due, stop: an idle poll takes no lock.
2. In a transaction, after `lock('outbox')`:
   1. Read `heads = dueOutboxHeads(now, batch, key?)`. These are pending rows with `next_attempt_at <= now` and `lease_until < now`, and with no pending row of the same `order_key` and a lower `pos` (correlated `NOT EXISTS`, the same SQL on both dialects).
   2. For each head, `update({ id }, { claimToken: t, leaseUntil: now + leaseMs, attempts: attempts + 1 })`.

A head that another instance has leased fails `lease_until < now`. The rows behind it fail `NOT EXISTS`. Its whole key therefore waits, which keeps per-key order across instances. `now` is the claiming instance's clock; leases are 60 s, so skew of milliseconds doesn't matter.

**Send.** The send runs outside any transaction. `leaseMs` defaults to 60 s, three times the Coop client's 20 s timeout, and `createTrustSafety` rejects a `leaseMs` below twice that timeout.

**Record.** In a transaction:

1. `update({ id, claimToken: t }, { status, attempts, nextAttemptAt, lastError, deliveredAt, claimToken: null, leaseUntil: 0 })`.
2. If it returned the id, do the report or appeal status bookkeeping in the same transaction. If it returned nothing, the lease ran out and another instance owns the row: log it and stop.
3. `outbox.parked` and other events are emitted after commit (today `#onParked` emits inside the write).
4. A recording error is retried with backoff. If it never succeeds, the lease runs out and the row is sent again (at least once, R7).

**Attempts.** `attempts` is incremented at claim, so a row being sent counts as "handed to Coop at least once". That is what `sentRows()` needs, and it replaces the in-process `#sending` set. `sentRows()` orders by `pos`.

**Crashes.** A crash between claim and record leaves a row whose lease ends. Another instance then sends it again, with the incremented `attempts` already counting toward `maxAttempts`.

### 4.3 Webhooks: copies of one body, one at a time (R3)

Each delivery's own `webhook_events` row carries its lease (`lease_owner`, `lease_until`). `R3Guard.serialize(hash, deliveryId, run)` (§6):

1. **Acquire**, in a transaction after `lock('wh:<hash>')`:
   1. Find rows with this `hash` and `lease_until > now`. If there is one, another copy holds the body: remember its row id as `holder`, wait (25 ms, backing off to 250 ms), and acquire again. After `webhooks.waitMs` (default 20 s, below Coop's 30 s per-attempt timeout), answer 500 so Coop retries.
   2. Revoke expired leases on this hash: `update({ hash, leaseUntil: { gt: 0 } }, { leaseOwner: null, leaseUntil: 0 })`. A holder that paused past its lease then fails its fence.
   3. Dedupe by delivery id, unchanged: the same delivery id and body already processed successfully → `duplicate: true`.
   4. Otherwise insert this delivery's row with `lease_owner = <instance id>:<row id>` and `lease_until = now + 60 s`.
2. **Reuse the holder's answer.** If this copy waited, and `holder`'s row has the same `delivery_id` (both NULL counts as the same), answer from that row, not from clocks:
   - success (`outcome` set, `error` null) → 200 with `duplicate: true`;
   - failure → 500, so that a duplicate of a failing delivery fails too;
   - revoked before finishing → process.
3. **Process.** The holder renews every 20 s: `update({ id, leaseOwner: me }, { leaseUntil: now + 60 s })`. If that returns nothing, it marks itself lost. Dispatch checks the mark before each effect and the ledger transaction, and the ledger transaction fences in its second statement: `update({ id, leaseOwner: me }, { leaseUntil })`. If that returns nothing, the transaction aborts, and the copy answers 500 (the new holder produces the real answer).
4. **Finish.** Writing `outcome` or `error` also sets `lease_until = 0`, releasing the lease.

A copy under another delivery id waits, then goes through the ledger, as today.

### 4.4 Effects and ledger writes

The order of dispatch is unchanged:

1. R3 guards (read-only pre-check; returns early on duplicate or refusal).
2. HMA banking.
3. Effects (`then` included), outside any transaction.
4. One transaction:
   1. `lock('ref:<refKey>')`.
   2. The webhook fence (§4.3).
   3. Re-read the active enforcements for `refKey`, and re-run `R3Guard.checkAction` and the `existing` lookup on them.
   4. If the answer is now duplicate or refused, write only the webhook outcome and return it. If `existing` now exists, append `event_hashes` instead of inserting, and send no second notice.
   5. Otherwise write as today: superseding and reversing, the enforcement insert, notifications, report resolution.
5. Events are emitted after commit.

An appeal decision writes in a transaction after `lock('ref:<enforcement.ref>')` and re-reads the appeal's status inside it. If it was decided meanwhile, it writes nothing.

**Residual race.** Effects run before the re-check. If two different bodies for one item race, for example a rule hit and a moderator decision, the loser's effect has already run when its ledger write is refused. One process has the same window today, across its awaits. Effects are idempotent state transitions, so the next decision or a retried delivery puts the app's state right. It is not closed in this revision; closing it means serializing all dispatch per item (open question 2). The re-check does guarantee a single ledger outcome per item.

### 4.5 Sequence numbers

- **Outbox order** is `pos`, assigned by the database at insert (§3). Together with "submit after the app's write" (§2.5), two edits of one item are ordered by commit, not by any clock.
- **`nextSeq()`** stays per process. Every comparison that uses it is R3 code: the ordering guard, the Ignore version scope, and report resolution "before the next version". It assumes instance clocks agree to within ~100 ms. A larger skew can, within that window only, apply a rule hit about a version a moderator already ruled on, or treat an Ignore as about the latest version. The design already accepts the same kind of window for rule hits (design.md §3.4 step 5). `doctor` warns when the database clock (`now()` on Postgres) and the instance's differ by more than 100 ms.
- **Notification `seq`** only orders the inbox for display.

### 4.6 SQLite

On SQLite, multi-instance means several processes on one file. `lock()` and the first migration statement are writes, so they take the database write lock; other processes wait through `busy_timeout`, or get `SQLITE_BUSY` and are retried. The intended deployment is one process per SQLite file. Several instances should use Postgres.

## 5. Outbox draining

```ts
outbox?: {
  intervalMs?: number | false;   // poller; default 1000. false: manual (no timers, no after-commit kick)
  batch?: number;                // rows per claim; default 20
  leaseMs?: number;              // default 60_000
  backoffMs?: number[]; maxAttempts?: number;   // unchanged
  /** Queue mode: called whenever a key has work due at `runAt`. `tx` is the transaction the row is written in. */
  schedule?: (job: { key: string; runAt: number }, opts: { tx: unknown }) => Promise<void>;
  /** true: schedule() writes in `tx` (pg-boss, graphile-worker), so its errors roll the write back. Default false. */
  scheduleIsTransactional?: boolean;
  sweepMs?: number;              // poller interval when `schedule` is set; default 60_000
}
ts.drain(opts?: { maxMs?: number }): Promise<{ delivered: number; parked: number; remaining: number }>
ts.outbox.drainKey(key: string): Promise<{ delivered: number; nextRunAt: number | null }>
ts.outbox.kick(): void
```

There are three ways to drain the outbox:

- **Poll (default).** Every instance runs the claim loop every `intervalMs`. The idle pre-check (§4.2) keeps a quiet poll to one indexed read. Library-own commits (`submit` without `tx`, reports, appeals, webhooks) kick it at once.
- **Manual.** With `intervalMs: false`, nothing runs in the background: no timers, and no kick after commit, because a serverless runtime freezes after the response and would leave a claimed row leased for 60 s. A cron job or handler calls `await ts.drain({ maxMs })`, which claims and sends until nothing is due or the time is up, and `await ts.prune()`.
- **Queue.** With `schedule` set, the library calls it:
  - after each outbox insert, with the transaction that wrote the row: the app's `tx` when joined, else the library's own (`StorageTx.handle`), so a report, an appeal or an effect's submit can be enqueued transactionally too;
  - after a retryable failure (`runAt: nextAttemptAt`).

  Without `scheduleIsTransactional`, a `schedule` error is caught and logged, and the row stays for the sweep: with BullMQ, a Redis outage must not fail every app write.

  The app's job calls `await ts.outbox.drainKey(job.key)`, which claims and sends the due heads of that key in a loop until none is due, and then returns `nextRunAt`. If `drainKey` throws (database unavailable), the job throws so the queue retries it. Backoff after a failed send belongs to the library, which schedules a new job at `nextAttemptAt`. The poller still runs every `sweepMs` as a safety net.

  A queue that shares the database (pg-boss, graphile-worker) enqueues with `tx`, so the job and the row commit together. A queue that doesn't (BullMQ) can't do that: a job that runs before the commit finds nothing and ends. The app should delay the job past its usual transaction length, and the sweep picks up anything left.

## 6. R3 isolation

Everything that exists only because Coop sends no delivery or decision id and signs no timestamp moves to `packages/core/src/r3/`. The rest of the code reaches it only through this interface:

```ts
export interface R3Guard {
  serialize(hash: string, deliveryId: string | null, run: (lease: WebhookLease) => Promise<WebhookResult>): Promise<WebhookResult>;
  /** Byte-identical-body duplicate, replay refusal after reversal, and "moderator decision stands". Null to proceed. Pure over its inputs, so it runs both as the pre-check and under the ref lock. */
  checkAction(event: ModerationEvent, row: WebhookEventRow, ledger: EnforcementRow[], submitted: OutboxRow | undefined): { outcome: string; refused?: string } | null;
  /** For an Ignore about an older version: which holds and reports it may touch. Null when it is about the latest. */
  ignoreScope(event: ModerationEvent, refKey: string): Promise<{ version: number; next: number } | null>;
  bankedByFailedAttempt(row: WebhookEventRow, refKey: string): Promise<EnforcementRow['banked']>;
  /** AsyncLocalStorage mark: item versions submitted while an effect runs are the library's. */
  runAsEffect<R>(fn: () => R): R;
  isEffect(): boolean;
}
interface WebhookLease { readonly lost: boolean; fence(tx: StorageTx): Promise<void> }
```

The ported code is moved without changes to its logic: decisions, outcome strings and events stay the same. Today's webhook, trust-safety and delivery tests are the specification, ported only to `await`. The two changes are the inputs, which come from storage instead of an in-process map, and `checkAction` being pure, so it can run twice.

What R3 costs, counted on today's code, to weigh against the upstream fix:

| Part | Lines |
| --- | --- |
| Ported: copy serialization (`#inFlight`) | ~20 |
| Ported: hash duplicate, rule replay refusal, "moderator decision stands" | ~20 |
| Ported: Ignore version scope (`#olderVersion`, `#isVersion`, the scope filters in `#applyDismiss`, `#resolveReports(before)`) | ~45 |
| Ported: `sameItemVersion` and `comparable` in `items.ts` (Coop's field coercion for sending stays, since `submit` needs it) | ~33 |
| Ported: `outbox.sentRows`/`lastSent` | ~20 |
| Ported: `#bankedByFailedAttempt` | ~15 |
| Ported: `seqOf`, `reversedSeqOf`, `nextSeq`, `eventIdFor`, the effect mark | ~20 |
| **Ported total** | **~170** |
| New: webhook lease acquire, wait, holder answer, renew, revoke and fence (§4.3) | ~90 |
| New: the re-check under the ref lock (§4.4) | ~15 |
| **New total** | **~105** |

That is about 275 lines in all. Of the tests, the R3 cases in `webhook`/`trust-safety`/`delivery` are about half, plus the lease tests in §10.

R3-only state, for a later migration to drop:

- `enforcements.event_hashes`, `seq`, `reversed_seq`;
- `outbox.seq`, `by_effect`;
- `webhook_events.hash`, `banked`, `lease_owner`, `lease_until`.

Once Coop signs a delivery id and a timestamp, all of this is replaced by a unique index on `delivery_id` (insert `ON CONFLICT DO NOTHING`, so concurrent copies collapse without leases) plus a timestamp window, and the ledger orders decisions by Coop's own time.

## 7. API changes, deletions, and notes for app developers

Deleted:

- `storage-sqlite.ts` and the `sqliteStorage` export.
- From `storage.ts`: `StorageBusyError`, `assertTimeout`, `whenIdle`, `whenIdleThen`, `Storage.busy`.
- From the outbox: `busyTimeoutMs`, the `#record` wait loop, the `#sending` set, the idle-checked `#due`.
- From `TrustSafety`: the `busyTimeoutMs` option and its validation, the `#write` idle wrapper, the idle wait in `#runEffect`, the in-process `#inFlight` map, and `submit`'s refusal of async loaders.
- The `delivery.test.ts` cases on busy connections (from "throws synchronously, rolling back…" to "…past busyTimeoutMs"). They are replaced by the transaction tests in §10.
- In design.md, §3.6's synchronous contract and the §7 rows "Storage interface is synchronous" and "The outbox reads and library writes wait…". For now §3.6 carries a pointer to this document; the text is removed with the implementation.

Migration notes (all breaking; the packages are unreleased):

- **Storage.** `storage: sqliteStorage(db)` becomes `storage: kyselyStorage(db)`. For SQLite, build the Kysely instance as `new Kysely({ dialect: new SqliteDialect({ database: nodeSqlite(new DatabaseSync(path)) }) })`. Run `await migrate(storage)` or `tskit migrate` before starting. Prototype `tskit_*` tables must be dropped.
- **Submitting.** `ts.submit(ref)` inside `BEGIN … COMMIT` becomes `await ts.submit(ref, data?, { tx })` inside `db.transaction().execute(async (tx) => …)`, after the app's own write. Always pass `tx` inside a transaction. The transaction must be READ COMMITTED (the Postgres default).
- **Loaders.** They receive `(id, { tx })` and must query through `tx` when it is set.
- **Async methods.** These now return promises: `status`, `me`, `isActive`, `enforcementsFor`, `enforcement`, `reportsBy`, `inbox(u).list`/`unreadCount`, `notify`, `webhookEvents`, `outbox.pending`/`parked`/`sentRows`/`lastSent`. `requireActive` and the `tskitRouter` handlers are async.
- **Options.** `outbox.autoStart: false` becomes `outbox.intervalMs: false`. `busyTimeoutMs` is gone; passing it throws `ConfigError` so stale configs fail loudly. `ts.storage.find` takes a `Where` with the same equality form as before.
- **CLI.** `--db` / `TSKIT_DB` take a URL, `postgres://…` or a SQLite file path. The CLI imports `pg` from the app's `node_modules` for Postgres URLs.
- **Several instances.** Use Postgres. Every instance may run the poller; no leader election is needed.

## 8. Example apps

**Forum: Postgres through Kysely and `pg`.**

- `DATABASE_URL` defaults (in `.env.example`) to `postgres://postgres:postgres123@localhost:5432/tskit_forum`, on the Postgres container Coop's compose file starts. It is a separate database; Coop's databases are not touched.
- `src/db.js` creates the forum tables with `CREATE TABLE IF NOT EXISTS` and runs `migrate(storage)`.
- Routes become async and use `db.transaction().execute(async (tx) => { …; await ts.submit(ref, undefined, { tx }) })`, with the submit after the app's write. Loaders and relations use `tx ?? db`.
- E2E: the `webServer` command runs `node scripts/reset-db.js && node src/server.js` with `DATABASE_URL=…/tskit_forum_e2e`. `reset-db.js` drops and recreates the database through the `postgres` maintenance database. It refuses any database name that doesn't start with `tskit_`, which guards Coop's databases.
- **Two-process scenario.** Playwright's `webServer` array starts a second forum process on port 4101 with the same `DATABASE_URL`; Coop's webhooks keep going to 4100. One scenario:
  1. A user posts and reports through 4101, and both pollers run.
  2. The moderator decides in Coop; the webhook lands on 4100.
  3. The removal shows on 4101, the reporter's notification shows on 4101, and an appeal filed through 4101 is decided once.

**Photos: SQLite through Kysely with `nodeSqlite`.**

- WAL, `foreign_keys` and `busy_timeout` are set as PRAGMAs.
- `tx(db, fn)` becomes `db.transaction().execute`, and the upload route passes `{ tx }`.
- E2E keeps `rm -rf .data/e2e`.

Both suites must stay 11/11 (forum 12 with the two-process scenario), with and without the R1 Coop prototype. `doctor` and `webhooks replay` in the READMEs take `--db "$DATABASE_URL"` (forum) and `--db .data/photos.sqlite` (photos).

## 9. Dependencies

| Package | Version | Where | License | Why |
| --- | --- | --- | --- | --- |
| kysely | ^0.29.9 | peer and dev of `@tskit/kysely`; dependency of both examples | MIT, no dependencies | the first adapter target |
| pg | ^8.23.1 | forum dependency; root dev (Postgres tests); optional peer of `@tskit/cli` | MIT; transitive: pg-pool, pg-protocol, pg-types, pg-connection-string, pgpass, postgres-array/bytea/date/interval, xtend (MIT), pg-int8, split2 (ISC), pg-cloudflare (MIT, optional) | Kysely's Postgres dialect needs it |
| @types/pg | ^8.23.1 | root dev | MIT | `pg` ships no types |

No SQLite driver is added (`node:sqlite` through the shim). Every addition needs mark's approval before it is installed. `kysely` is 0.x, so the range is `^0.29.9` (0.29 only), widened after testing each minor release.

## 10. Test plan

**Adapter conformance suite.** `describeStorageConformance(name, makeStorage)`, exported from `@tskit/testing` (vitest as an optional peer), so future adapters run the same suite. It runs against:

- `memoryStorage()`, for behaviour only;
- Kysely with `nodeSqlite` on a temporary file;
- Kysely with `pg` on `TSKIT_TEST_PG_URL`, in a fresh `tskit_test_<random>` database dropped afterwards. This runs in `pnpm test:pg`. Plain `pnpm test` runs memory and SQLite only and prints that Postgres was not run. `test:pg` must pass before merging.

It covers:

- every `Cond` form;
- `orderBy`, `desc`, `limit` and `columns`;
- round-trips: JSON, booleans, `null`, `seq` > 2^32;
- case-sensitive ids (`a` ≠ `A`);
- ISO range comparison;
- `insert` with `onConflict: 'nothing'` against both unique indexes, including the partial one (a resolved report doesn't block a new one);
- `update` and `delete` return values;
- commit and rollback;
- `join`: library rows roll back with the app's transaction; they are visible inside it and invisible outside it before commit (Postgres);
- `join` with a `ControlledTransaction`;
- `join` with a non-transaction handle throws;
- `join` under REPEATABLE READ throws the isolation error (Postgres);
- an app Kysely instance with `CamelCasePlugin` reads and writes library rows correctly;
- `lock()` mutual exclusion, shown with a barrier: a second transaction's next statement runs only after the first commits;
- reserved buckets: a held dynamic lock never blocks `lock('outbox')`;
- retry: an injected 40001 or 40P01 (Postgres) and `SQLITE_BUSY` (SQLite) on the first attempt succeeds on the second, and a fourth failure is surfaced;
- `dueOutboxHeads` per-key head selection by `pos`;
- `migrate()` idempotent; two concurrent `migrate()` on a fresh database (Postgres; SQLite with two Kysely instances on one file) apply each migration once;
- `missingMigrations()` on an empty database;
- the prototype-table error;
- `tablePrefix`;
- `tskit migrations sql` snapshot per dialect.

**Ported unit tests.** The `trust-safety`, `webhook`, `delivery` and `outbox` tests are ported to `await` and run against memory and SQLite, plus Postgres under `test:pg`. The busy-connection tests are deleted. Behaviour assertions stay as they are (the R3 specification).

**Transactions.** Against SQLite and Postgres:

- `submit` inside a rolled-back Kysely transaction leaves no row and sends nothing;
- inside a committed one, it is delivered by the next poll and by `kick()`;
- the loader receives `tx` and sees the uncommitted row (Postgres);
- on SQLite, a library call without `tx` inside an open app transaction rejects with the "pass { tx }" error (with a short test timeout), and the app's transaction still commits;
- a duplicate report inside a joined app transaction answers `duplicate`, and the app's transaction still commits.

**Multi-instance.** Two `TrustSafety` instances on one Postgres database, and on one SQLite file with two Kysely instances; not memory. The tests are deterministic: interleavings are forced with barriers through an injected `testHooks` option (`afterClaim`, `beforeRecord`, `afterLeaseAcquired`, `afterEffects`, `beforeLedgerTx`), never with random latency or sleeps.

- Claims: 10 keys with 20 rows each, with both instances' claims held at `afterClaim`. Each row is claimed by exactly one instance, sent once, and each key is sent in `pos` order.
- Outbox order with an injected clock offset (instance B 5 s behind): B's later edit of an item is still sent after A's earlier one, which is held in backoff.
- Lease expiry: an instance is held at `beforeRecord` past its lease. The other re-sends the row once, and the first one's outcome is fenced off (`update` returns nothing).
- One action body on both instances at once: the effect runs once, and the second answer is `duplicate: true`. Same delivery id with a failure: both answer 500. A different delivery id: judged by the ledger. Concurrent Ignore copies without a delivery id: processed once.
- Webhook lease takeover: the holder is held at `afterLeaseAcquired` past 60 s (injected clock). The waiter revokes and processes. The holder's fence fails, it writes no ledger row, and it answers 500.
- Two different bodies for one item on two instances (two rule hits; a rule hit and a moderator decision), both held at `beforeLedgerTx`: one enforcement row, one notice. The loser's outcome is "duplicate" or "refused" per the re-check.
- Two reports by the same reporter on two instances: one 201, one `duplicate`. An appeal decided concurrently: decided once.

**Queue hook.** A fake queue records `schedule` calls:

- the app's `tx` is passed when joined, and the library's handle for a report, an appeal and an effect's submit;
- the job's `drainKey` delivers every due head of the key;
- a job that runs before the commit finds nothing, and the sweep delivers the row later;
- a retryable failure schedules a job at `nextAttemptAt`;
- a `schedule` that throws is logged and doesn't roll back the app's write, unless `scheduleIsTransactional`, where it does;
- `drainKey` throws when the database is down.

**E2E.**

- Forum on Postgres (including the two-process scenario) and photos on Kysely/SQLite, with and without the R1 prototype.
- `tskit doctor --db` against both.

## 11. Open questions

1. **Queue mode** keeps the library table, which differs from the brief (§1). Mark to confirm with the owner.
2. **Per-item serialization of dispatch.** Should all dispatch for one item be serialized (a lease per item ref, held across effects), which closes the residual race in §4.4? It changes the R3 serialization from per body to per item, and so is more than a port. Recommendation: not in this revision.
3. **Effects inside the ledger transaction.** Should effects get `ctx.tx`, making effect and ledger atomic? Recommendation: not now. It needs loaders and effects to use `tx` everywhere, and it deadlocks single-connection SQLite when they don't.
4. **READ COMMITTED for `submit`.** The check applies to every joined call. `submit` alone is a plain insert, correct under any isolation level, so it could be exempt and let REPEATABLE READ apps submit transactionally. Keep it strict, as decided, or exempt `submit`?

## 12. Adding MySQL later

The executor interface and SQL generator leave room for a MySQL dialect. The known traps:

- **Snapshots.** REPEATABLE READ is MySQL's default, and InnoDB takes the snapshot at the first plain read, so lock-then-read needs READ COMMITTED pinned or locking reads (`FOR UPDATE`).
- **Upserts.** `INSERT … ON DUPLICATE KEY UPDATE` takes gap and next-key locks and can deadlock on a missing row. The pre-seeded `UPDATE` locks avoid that.
- **DDL** commits implicitly, so migrations aren't atomic and need `GET_LOCK` and a single runner.
- **No `RETURNING`.** Affected-row counts need `ROW_COUNT()` or driver counts (with `CLIENT_FOUND_ROWS` semantics), and the fences need rewriting.
- **Index length.** Indexed text needs `varchar(≤768)` under `utf8mb4`, with composite keys within 3072 bytes.
- **Collation.** `utf8mb4_bin` is needed so ids are case-sensitive and ISO strings compare by byte.
- **Partial indexes** don't exist: the open-report unique key needs a generated column (`open_key = IF(status IN (…), CONCAT(reporter, '\0', target), NULL)`).
- **Retry codes:** 1213 (deadlock) and 1205 (lock wait timeout).
- **Testing:** `mysql2` as a dev dependency and a `mysql:8.4` conformance run.
