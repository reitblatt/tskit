# Design revision: storage

Status: proposed, 2026-12-09 (revision 3, after review rounds 1–2). Supersedes [design.md](design.md) §3.6 and the two §7 rows on synchronous storage. Everything else in design.md stands.

The prototype's storage is a synchronous adapter over `node:sqlite`, so that `ts.submit()` could write its outbox row inside the app's own `BEGIN … COMMIT` on a shared connection. That is what `busy()`, `whenIdle`, `whenIdleThen`, `StorageBusyError` and `busyTimeoutMs` exist for. Real apps run Postgres (or MySQL) through Kysely, Prisma, Drizzle, Knex or Lucid. These are all async, often run as several instances, and sometimes come with a job queue. This revision makes storage async, passes the app's transaction explicitly, and makes the outbox and webhook handling correct across instances.

Supported and tested dialects:

- **Postgres:** any number of instances.
- **SQLite through Kysely:** one process per database file. Several processes on one SQLite file are not supported.
- **MySQL:** out of scope for this revision (§12).

## 1. Decisions

| Decision | Why |
| --- | --- |
| `Storage` is async. Core ships `sqlStorage(executor)`, which generates its own SQL for Postgres and SQLite, and `memoryStorage()` | One SQL implementation is tested against both dialects. Another ORM needs only a small executor per driver (§2.2) |
| First adapter: `@tskit/kysely`, `kyselyStorage(db)`, with `kysely` as a peer dependency | Kysely is the first target. Core stays free of dependencies |
| `node:sqlite` stays only behind Kysely's `SqliteDialect`, through a 25-line shim `nodeSqlite(DatabaseSync)`. There is no raw `node:sqlite` adapter | Kysely's mutex on the single connection keeps transactions from interleaving. A raw adapter would need the `busy()` machinery again. The shim avoids `better-sqlite3`, which has a native build and an install script |
| The transaction is explicit: every method that reads or writes storage or calls an app hook takes `{ tx }`, and passes it to every app hook it calls (`load`, `relations.*`, `canReport`, `canView`, `describe`) | "Saved" then implies "will reach Coop". Inside an app transaction, no library read goes to another connection: on SQLite that would wait on the mutex, and on Postgres it would miss uncommitted rows and add pool pressure |
| Without `{ tx }`, a library call runs in a transaction of its own and commits before it returns | This is the natural behaviour for apps without transactions, and for effects |
| Locks are native and transaction-scoped. On Postgres, `pg_advisory_xact_lock(namespace, fnv1a32(name))`. On SQLite, `lock()` does nothing: library transactions start with `BEGIN IMMEDIATE`, and there is one process with one connection | No lock table, no seeded rows, no bucketing. It works inside joined app transactions and under PgBouncer transaction pooling |
| `submit` takes a per-item lock (`item:<entity>:<id>`) as the first statement of its transaction, joined or not, and runs the loader under it | Outbox order (`pos`) then follows the order in which versions were loaded, and so committed, whatever the app writes and however long a caller stalls |
| Library-owned Postgres transactions run at READ COMMITTED. They make 3 attempts in total on serialization failure or deadlock (40001, 40P01) | Lock-then-read needs fresh snapshots per statement, and a deadlock is retried rather than surfaced |
| Joined `report`, `appeal` and `recordEnforcement` require the app's transaction to be READ COMMITTED (checked on Postgres). `submit` is exempt | Their read-then-insert checks assume fresh reads. `submit` is an insert under its item lock, which is correct under any isolation level |
| Duplicate reports and appeals are refused by unique indexes (`INSERT … ON CONFLICT DO NOTHING`) | A natural key exists. It holds under any interleaving and doesn't abort a joined transaction |
| Single-connection SQLite transactions are opened through `db.connection().execute(…, { signal: AbortSignal.timeout(5000) })` with `BEGIN IMMEDIATE` | A library call that would wait forever on a connection the app's transaction holds rejects with "pass { tx }" instead |
| Effects run outside library transactions, as today, at least once, and must be idempotent | A transaction held across app code invites deadlocks and holds locks during the app's I/O |
| The outbox is ordered by a database-assigned `pos`. A row is claimed with a lease. Claim and record are each fenced by a conditional `UPDATE … RETURNING id` | Per-key order doesn't depend on instance clocks. A crashed instance's rows are re-sent after the lease ends, and neither a late record nor a stale claim can act on a row that has moved on. Delivery stays at least once (R7) |
| R3 copy serialization: on SQLite and in memory, today's in-process `#inFlight` map, unchanged. On Postgres, `pg_advisory_xact_lock` on the body hash in one dispatch transaction that also holds the webhook row and ledger writes, with a per-instance concurrency cap | This adds the least R3 code. The lock is released by commit or by a dead connection, so it fences itself, with no lease columns and no renewal |
| Ledger writes re-check the R3 guards, the `existing` lookup and dismiss holds under `lock('ref:<refKey>')`, reading every ledger row for the item and the item's latest submission | Two different bodies for one item can't both pass the checks and both write |
| **Different from the brief:** queue mode still writes every outbox row to the library table; the queue only replaces the poller as the trigger | (1) Report and appeal status follow delivery and must commit with the outbox outcome. (2) `doctor`, `outbox.parked()` and the backoff and park rules need one place where rows and their errors live. (3) Leases fence duplicate sends. (4) R3 reads the item's version history from the outbox. Reasons 1–3 stay after R3 is fixed. Needs owner sign-off |
| Versioned migrations are generated per dialect from one definition in core. `migrate(storage)` and `tskit migrate` apply them; `tskit migrations sql` prints them. `ts.ready()` checks the schema | Apps keep their own migration tool; the library never runs DDL on its own at startup |
| snake_case columns, `tablePrefix` (default `tskit_`), and on Postgres an optional `schema`. Every table name goes through one `qualify()` | A separate schema keeps Prisma Migrate and Drizzle Kit from proposing to drop the library's tables (§3.4). It only changes `qualify()` |
| R3's `seq` stays as `nextSeq()` (wall clock × 1000, monotonic within one process), with a documented tolerance (§4.6) | It only orders decisions against submissions for R3 guards, where events are seconds apart |
| The R3 workaround code moves into `packages/core/src/r3/` behind one interface (§6), and must not grow beyond what correctness across instances needs | So it can be deleted once Coop signs a delivery id and a timestamp |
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

export interface StorageTx extends StorageOps {
  /** Postgres: pg_advisory_xact_lock(namespace, fnv1a32(name)); waits up to `timeoutMs` when given. SQLite and memory: no-op. */
  lock(name: string, opts?: { timeoutMs?: number }): Promise<void>;
  /** The executor's transaction handle; what app hooks and `schedule()` receive as `tx`. */
  readonly handle: unknown;
}

export interface Storage<Tx = unknown> extends StorageOps {
  readonly dialect: 'postgres' | 'sqlite' | 'memory';
  /**
   * Runs `fn` in a new library transaction (Postgres: READ COMMITTED, 3 attempts on 40001/40P01,
   * so `fn` must only touch the database; SQLite: BEGIN IMMEDIATE). With `join` (an app transaction
   * handle) it runs `fn` inside that transaction once, without commit, rollback or retry. A `join`
   * that isn't a transaction handle of this storage throws.
   */
  transaction<R>(fn: (tx: StorageTx) => Promise<R>, opts?: { join?: Tx; retry?: boolean }): Promise<R>;
  /** Postgres: throws unless the joined handle is READ COMMITTED. Cached per handle. */
  assertReadCommitted(tx: Tx): Promise<void>;
  migrate(): Promise<string[]>;
  /** Migration ids the database lacks. Throws on prototype tables (§3.3). */
  missingMigrations(): Promise<string[]>;
}
```

`StorageOps` on `Storage` itself runs each statement in autocommit. `Tables` keeps today's row types, plus `pos`, `leaseUntil` and `claimToken` on the outbox (§3). The SQL implementation maps camelCase fields to snake_case columns.

### 2.2 `SqlExecutor` and `sqlStorage` (core)

```ts
export interface SqlExecutor<Tx = unknown> {
  readonly dialect: 'postgres' | 'sqlite';
  readonly placeholders?: 'dollar' | 'question';     // default: $n on Postgres, ? on SQLite
  /** One statement; returns SELECT or RETURNING rows, else []. Runs on `tx` when given. */
  query(sql: string, params: unknown[], opts?: { tx?: Tx; signal?: AbortSignal }): Promise<Record<string, unknown>[]>;
  /** Postgres: READ COMMITTED. SQLite: BEGIN IMMEDIATE; `signal` cancels waiting for the connection. */
  transaction<R>(fn: (tx: Tx) => Promise<R>, opts?: { signal?: AbortSignal }): Promise<R>;
  isTransaction(handle: unknown): handle is Tx;
  /** False on single-connection drivers: library calls then pass a 5 s `signal`. */
  readonly multipleConnections: boolean;
  /** Postgres 40001, 40P01. */
  isRetryable(e: unknown): boolean;
}
export function sqlStorage<Tx>(executor: SqlExecutor<Tx>, opts?: { tablePrefix?: string; schema?: string }): Storage<Tx>;
```

How `sqlStorage` writes its SQL:

- **Results.** It never needs an affected-row count. Fences and counts use `RETURNING id` (SQLite 3.35+, and `node:sqlite` ships 3.54).
- **Identifiers.** Every table name goes through `qualify(table)`, which gives `"<schema>"."<prefix><table>"`. `schema` is Postgres-only; passing it on SQLite throws.
- **Values.** JSON is stored as text. Booleans are `true`/`false` on Postgres and `1`/`0` on SQLite. Bigints are decoded with `Number()`, since `pg` returns `int8` as a string; values stay below 2^53.

Executors for other drivers are about 40 lines each, one per driver. They are untested sketches until they ship:

- **Prisma:** `(tx ?? prisma).$queryRawUnsafe(sql, ...p)`. `$transaction(fn, { isolationLevel: 'ReadCommitted' })`.
- **Knex and Lucid:** `placeholders: 'question'` with `(tx ?? knex).raw(sql, p)`. The result is `rows` on `pg` and an array on SQLite.
- **Drizzle:** `(tx ?? db).execute(sql.join([sql.raw(part0), sql.param(v1), sql.raw(part1), …]))`, or `.all()`/`.run()` on SQLite. This keeps the app's Drizzle transaction object as `tx`.

### 2.3 `@tskit/kysely`

```ts
export function kyselyStorage(db: Kysely<any>, opts?: { tablePrefix?: string; schema?: string; dialect?: 'postgres' | 'sqlite' }): Storage<Transaction<any>>;
export function nodeSqlite(db: DatabaseSync): SqliteDatabase;   // for new SqliteDialect({ database: nodeSqlite(db) })
```

- **`query`** runs `(tx ?? db).withoutPlugins().executeQuery(CompiledQuery.raw(sql, params), { signal })`. `withoutPlugins()` keeps an app's `CamelCasePlugin` from rewriting rows.
- **`transaction` on Postgres** runs `db.withoutPlugins().transaction().setIsolationLevel('read committed').execute(fn)`.
- **`transaction` on SQLite** runs `db.connection().execute(async (c) => { BEGIN IMMEDIATE; fn(c); COMMIT | ROLLBACK }, { signal })`. `TransactionBuilder.execute` takes no signal. `connection().execute` does, and the signal abandons the wait on Kysely's connection mutex. Its handle `c` is accepted by `isTransaction` alongside Kysely's `Transaction` and `ControlledTransaction`.
- **Dialect.** `opts.dialect` if given. Otherwise `db.getExecutor().adapter` (marked `@internal`, pinned by a test) is checked with `instanceof PostgresAdapter | SqliteAdapter`, then by the class names along its prototype chain, which works when the app has a duplicate copy of Kysely. If neither matches, it throws, asking for `opts.dialect`.
- **`multipleConnections`** is `adapter.supportsMultipleConnections !== false`.
- **`nodeSqlite`** adapts `StatementSync` to Kysely's `SqliteDatabase`: `reader` is `stmt.columns().length > 0` (true for `RETURNING`), and `all`, `run` and `iterate` spread the parameter array. The app sets `PRAGMA journal_mode = WAL`.

### 2.4 `memoryStorage()`

Each transaction works on a copy of the tables, swapped in on commit, under one async mutex. `lock()` does nothing. `join` takes a handle from `memoryStorage().transaction()`. The unique indexes are enforced. Memory storage is for behaviour tests; it can't show races.

### 2.5 Transaction model

```ts
await db.transaction().execute(async (tx) => {
  await tx.updateTable('posts').set(edit).where('id', '=', id).execute();
  await ts.submit(ts.ref('post', id), undefined, { tx });   // the loader runs under the item lock, with { tx }
});
```

`submit(ref, data?, { tx }?) → Promise<OutboxRow>` runs in `storage.transaction(fn, { join: tx })`:

1. `lock('item:<entity>:<id>')`.
2. Load the data, `data ?? await load[entity](id, { tx: t.handle })`; if nothing loads, throw `TsError('not_found')`. Then `toCoopItem`.
3. Insert the outbox row.
4. Joined, or with `scheduleIsTransactional`: `schedule` (§5).

After a commit the library owns, it calls `schedule` (non-transactional queues) or kicks the poller. A joined row is sent by the next poll, or straight away if the app calls `ts.outbox.kick()` after committing.

**Ordering.** Two submits of one item serialize on the item lock. The later one loads after the earlier one committed, so it gets the higher `pos` and the newer data. In a joined transaction the lock is held until the app commits.

Passed `data` is only as fresh as the moment the app read it. Pass it when it comes from the write in the same transaction. Otherwise let the loader run under the lock.

Under REPEATABLE READ the loader sees the transaction's snapshot, which is the app's chosen semantics.

**No `tx`.** The library commits its own transaction. The outbox row is saved even if the app's later write fails; the next submit corrects Coop.

**Pitfalls.**

- *SQLite.* A library call without `{ tx }` while the app's transaction is open rejects after 5 s with "a transaction holds the only database connection: pass { tx } to ts.<method>()". So does any library call (poller, webhook) that waits longer than 5 s behind a long app transaction; the poller retries on its next tick, and a webhook answers 500.
- *Postgres.* The same call goes to another pool connection. It isn't atomic with the app's write. Many concurrent callers doing it can exhaust the pool (`pg` default 10). This is documented; it can't be detected through Kysely.

**Readiness.** Every storage-touching public method, `handleWebhook` included, awaits `ts.ready()`. Only success is memoized, so a failed check runs again on the next call, after the app has migrated.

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

**Source.** `{ id: '0001_init', steps: Step[] }`. A `Step` is one of `createTable`, `addColumn`, `dropColumn`, `createIndex`, `dropIndex`, or `raw({ postgres, sqlite })`. On SQLite, `dropColumn` drops the column's indexes first, which dropping the R3 columns needs. Core compiles the steps per dialect, prefix and schema. Each migration ends by inserting its id into `migrations`.

**`migrate(storage)` / `tskit migrate --db <url>`** runs in one library transaction:

- *Postgres:* `lock('migrate')` first. Then `CREATE SCHEMA IF NOT EXISTS` (with `schema`), `CREATE TABLE IF NOT EXISTS <migrations>`, and the missing migrations. DDL is transactional on Postgres, and a concurrent runner waits on the lock, then finds nothing to do.
- *SQLite:* `BEGIN IMMEDIATE`, so the transaction holds the write lock from its start.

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

| Transaction | Lock (first statement) |
| --- | --- |
| `submit` | `item:<entity>:<id>` |
| outbox claim | `outbox` |
| ledger write (action, dismiss, appeal decision) | `ref:<refKey>` |
| webhook dispatch (§4.4) | `wh:<hash>`, then `ref:<refKey>` at its ledger step |
| migration | `migrate` |

A transaction never takes two of these out of order: dispatch takes `wh:` before `ref:`, and nothing takes them the other way round. A deadlock caused by the app's own locks surfaces as 40P01. Library-owned transactions retry it; the dispatch transaction answers 500, and Coop retries.

Joined calls are never retried.

- `submit` takes only its item lock.
- `report` and `appeal` dedupe through unique indexes: `insert(…, { onConflict: 'nothing' })` returning false means `TsError('duplicate')`. The outbox row goes in only after a successful insert, in the same transaction.
- Their read-then-insert checks (an appeal on an enforcement reversed meanwhile, the reporter suspended meanwhile) are best-effort under any isolation level. READ COMMITTED makes them read the latest commits; it doesn't prevent write skew. The unique indexes are the guarantee.

### 4.2 Outbox

**Claim.**

1. Outside a transaction, `dueOutboxHeads(now, 1)`. If nothing is due, stop: an idle poll takes no lock.
2. In a transaction, after `lock('outbox')`, read the heads with `dueOutboxHeads(now, batch, key?)` (`batch` default 20). A head is a pending row with `next_attempt_at <= now` and `lease_until < now`, and no pending row of its `order_key` with a lower `pos` (`NOT EXISTS`, served by the partial index).
3. For each head:

   ```sql
   UPDATE … SET claim_token = :t, lease_until = :now + :leaseMs, attempts = attempts + 1
   WHERE id = :id AND status = 'pending' AND claim_token IS NOT DISTINCT FROM :tokenAsRead
     AND next_attempt_at <= :now AND lease_until < :now
   RETURNING id
   ```

   Only returned ids are sent. A late record of an expired lease, which sets `claim_token = null`, makes the update miss. So a delivered row is never re-sent, a parked row is never re-parked, and the next row of the key can't overtake.

**Send.** Outside any transaction. `leaseMs` defaults to 60 s, three times the Coop client's 20 s timeout; a `leaseMs` below twice the client timeout is rejected.

**Record.** In a transaction:

1. `update({ id, claimToken: t }, { status, nextAttemptAt, lastError, deliveredAt, claimToken: null, leaseUntil: 0 })`. `attempts` keeps the value the claim set. Today's `#outcome` writes `row.attempts + 1`, and porting that unchanged would count each attempt twice.
2. If the id came back, do the report or appeal bookkeeping in the same transaction. If not, the row belongs to someone else: log it and stop.
3. Events (`outbox.parked`, …) are emitted after commit.
4. A failed record is retried with backoff. If it never succeeds, the lease ends and the row is re-sent (at least once, R7).

`attempts` is incremented at claim, so a row being sent counts as "handed to Coop at least once". That is what `sentRows()` needs (ordered by `pos`), and it replaces the in-process `#sending` set.

**Release.** `ts.drain({ maxMs })` and `ts.close()` release claimed rows they haven't sent: `update({ id, claimToken: t }, { claimToken: null, leaseUntil: 0, attempts: claimed - 1 })`. `drain` also claims at most as many rows as fit in the remaining time at 20 s each.

### 4.3 Ledger writes

Dispatch order is unchanged:

1. Pre-check.
2. HMA banking.
3. Effects, outside any transaction.
4. Ledger transaction.
5. Events after commit.

`R3Guard.checkAction` takes every ledger row for the item (active and reversed) and the item's latest submission (`lastSent`). Both are read for the pre-check and read again under the lock.

The ledger transaction, after `lock('ref:<refKey>')`:

- **Action.** Re-run `checkAction` and the `existing` lookup. If the answer is now duplicate or refused, write only the webhook outcome. If `existing` now exists, append `event_hashes` and send no second notice. Otherwise write as today.
- **Dismiss.** Re-read the holds and keep only those still active. Reverse them, and send `released` only if one was reversed. Report resolution already updates only `submitted` reports.
- **Appeal decision.** Lock `ref:<enforcement.ref>`, re-read the appeal's status, and write nothing if it was decided meanwhile.

**Losing body's banked content.** When the re-check refuses or merges a body that banked HMA content (its `webhook_events.banked`), the content is removed from the bank after commit, unless an enforcement references it.

**Residual race.** Effects run before the re-check. The loser's effect (including a hold's `undo`) has already run when its ledger write is refused; one process has the same window today. Effects are idempotent state transitions, so the next decision corrects the app's state. Closing it would mean serializing dispatch per item (§11).

### 4.4 Webhooks: copies of one body, one at a time (R3)

`R3Guard.serialize(hash, deliveryId, run)`:

- **SQLite and memory.** Today's in-process `#inFlight` map, unchanged: one process per database.
- **Postgres.** One dispatch transaction per delivery:
  1. Wait for a slot under `webhooks.maxConcurrent` (default 4, below `pg`'s pool of 10).
  2. Record the ids of the stored rows with this `hash`.
  3. `lock('wh:<hash>', { timeoutMs: webhooks.waitMs })`, via `SET LOCAL lock_timeout`; default 20 s, below Coop's 30 s per-attempt timeout. A timeout answers 500.
  4. If a row with this `hash` and the same `delivery_id` (NULL = NULL) appears that wasn't there before the wait, a copy finished while this one waited, so answer as it did: success → 200 with `duplicate: true`; error → 500.
  5. Otherwise insert this delivery's row, then run the dispatch (§4.3) inside a savepoint. Its ledger writes run in this same transaction.
  6. On error, roll back to the savepoint, record the error on the row, and commit. A waiter then sees the error and answers 500.

  A crashed instance's connection closes, which rolls back and releases the lock. No lease columns, renewal or fence are needed.

  The cost: one pool connection held per in-flight webhook, for the length of the effects and HMA calls, which is what the cap bounds.

Effects in a dispatch transaction run on other connections (or a `submit` without `tx`). Holding `wh:` while they take `item:` locks can't form a cycle, because nothing takes `wh:` after `item:`.

### 4.5 SQLite

One process per database file, so Kysely's mutex serializes every transaction and `BEGIN IMMEDIATE` makes each one a writer from its start. Several processes on one file are unsupported. Nothing prevents them, but the docs and `doctor` say so.

### 4.6 Sequence numbers

- **Outbox order** is `pos`, which the item lock makes follow load and commit order (§2.5).
- **`nextSeq()`** stays per process. It is used only by R3 comparisons: the ordering guard, the Ignore version scope, and report resolution "before the next version".
  - It assumes instance clocks agree within ~100 ms. A larger skew can, within that window only, apply a rule hit about an already-ruled version, or treat an Ignore as about the latest version. design.md §3.4 step 5 already accepts the same kind of window.
  - `doctor` warns when the instance's clock and Postgres `now()` differ by more than 100 ms.

## 5. Outbox draining

```ts
outbox?: {
  intervalMs?: number | false;   // poller, default 1000; false = manual: no timers, no after-commit kick
  batch?: number; leaseMs?: number; backoffMs?: number[]; maxAttempts?: number;
  /** Queue mode: a key has work due at `runAt`. */
  schedule?: (job: { key: string; runAt: number }, opts: { tx?: unknown }) => Promise<void>;
  /** true: schedule() writes in `tx` (pg-boss, graphile-worker). Default false. */
  scheduleIsTransactional?: boolean;
  sweepMs?: number;              // poller interval in queue mode, default 60_000
}
ts.drain({ maxMs? }), ts.outbox.drainKey(key), ts.outbox.kick()
```

There are three ways to drain the outbox:

- **Poll (default).** Every instance runs the claim loop every `intervalMs`. Commits the library owns kick it at once.
- **Manual.** With `intervalMs: false`, nothing runs in the background: a serverless runtime freezes after the response and would leave claimed rows leased. A cron job calls `await ts.drain({ maxMs })` and `await ts.prune()`.
- **Queue.** `schedule` is called for each new row and after each retryable failure (`runAt: nextAttemptAt`):
  - With `scheduleIsTransactional`, it is called inside the transaction with `tx` (the app's when joined, else `StorageTx.handle`), so job and row commit together. Its errors roll the transaction back.
  - Otherwise it is called after the library's own commit, so a retried transaction can't enqueue twice and a job can't run before the row exists. Its errors are logged, and the row stays for the sweep.
  - Joined rows are scheduled inside the app's transaction, because the library can't see the app's commit. A BullMQ job may then run before the commit and find nothing, so the app delays the job and the sweep catches the rest.

  The job calls `await ts.outbox.drainKey(key)`, which claims and sends the key's due heads until none is due. If it throws (database down), the job throws so the queue retries. Backoff after a failed send belongs to the library.

## 6. R3 isolation

Everything that exists only because Coop sends no delivery or decision id and signs no timestamp moves to `packages/core/src/r3/`:

```ts
export interface R3Guard {
  serialize(hash: string, deliveryId: string | null, run: (write: LedgerWriter) => Promise<WebhookResult>): Promise<WebhookResult>;
  /** Pure: duplicate body, replay refusal after reversal, "moderator decision stands". Null to proceed. */
  checkAction(event: ModerationEvent, row: WebhookEventRow, ledger: EnforcementRow[], lastSent: OutboxRow | undefined): { outcome: string; refused?: string } | null;
  ignoreScope(event: ModerationEvent, refKey: string, tx?: StorageTx): Promise<{ version: number; next: number } | null>;
  bankedByFailedAttempt(row: WebhookEventRow, refKey: string): Promise<EnforcementRow['banked']>;
  runAsEffect<R>(fn: () => R): R;   // AsyncLocalStorage mark for byEffect
  isEffect(): boolean;
}
/** Runs a ledger write in the dispatch transaction (Postgres) or in a new library transaction (SQLite, memory). */
type LedgerWriter = <R>(fn: (tx: StorageTx) => Promise<R>) => Promise<R>;
```

The ported logic is unchanged: decisions, outcome strings and events stay the same. Today's webhook, trust-safety and delivery tests are the specification, ported to `await`. `checkAction` is made pure, so that it can run under the lock.

| R3 code | Lines |
| --- | --- |
| Ported: `#inFlight` (kept as the SQLite and memory path) | ~20 |
| Ported: hash duplicate, rule replay refusal, "moderator decision stands" | ~20 |
| Ported: Ignore version scope (`#olderVersion`, `#isVersion`, the filters in `#applyDismiss`, `#resolveReports(before)`) | ~45 |
| Ported: `sameItemVersion` and `comparable` (the send-side field coercion stays in `items.ts`) | ~33 |
| Ported: `sentRows`/`lastSent`, `#bankedByFailedAttempt`, `seqOf`, `reversedSeqOf`, `nextSeq`, `eventIdFor`, the effect mark | ~55 |
| **Ported total** | **~170** |
| New: Postgres copy serialization (slot cap, lock with timeout, answer from the copy that finished, savepoint) | ~35 |
| New: re-running the R3 guards under the ref lock | ~10 |
| **New total** | **~45** |

That is about 215 lines in total. The re-check of `existing` and dismiss holds and the losing-bank cleanup are concurrency fixes that stay after R3, so they aren't counted.

R3-only columns, dropped later with `dropColumn`: `enforcements.event_hashes`, `seq`, `reversed_seq`; `outbox.seq`, `by_effect`; `webhook_events.hash`. After R3 is fixed, copy serialization becomes a unique index on `delivery_id` (`ON CONFLICT DO NOTHING`), and the ledger orders decisions by Coop's own time.

## 7. API changes, deletions, and notes for app developers

Deleted:

- `storage-sqlite.ts` and `sqliteStorage`.
- From `storage.ts`: `StorageBusyError`, `assertTimeout`, `whenIdle`, `whenIdleThen`, `Storage.busy`.
- From the outbox: `busyTimeoutMs`, the `#record` wait loop, the `#sending` set, the idle-checked `#due`.
- From `TrustSafety`: `busyTimeoutMs` and its validation, the `#write` idle wrapper, the idle wait in `#runEffect`, and `submit`'s refusal of async loaders.
- The busy-connection cases in `delivery.test.ts`.
- In design.md, §3.6's synchronous contract and the two §7 rows. §3.6 carries a pointer for now; the text is removed with the implementation.

Migration notes (all breaking; the packages are unreleased):

- **Storage.** `sqliteStorage(db)` becomes `kyselyStorage(db)`. For SQLite, build it as `new Kysely({ dialect: new SqliteDialect({ database: nodeSqlite(new DatabaseSync(path)) }) })`, with one process per file. Run `migrate` or `tskit migrate` before starting. Prototype `tskit_*` tables must be dropped.
- **Submitting.** `await ts.submit(ref, data?, { tx })` inside `db.transaction().execute(async (tx) => …)`, after the app's write. Inside a transaction, pass `{ tx }` to every `ts` call.
- **Hooks.** `load`, `relations.thread`/`byCreator`, `canReport`, `canView` and `describe` get `{ tx }` as their last argument, and must query through it when it is set.
- **Async methods.** These now return promises and take `{ tx }`: `status`, `me`, `isActive`, `enforcementsFor`, `enforcement`, `reportsBy`, `inbox(user, { tx })`, `notify`, `webhookEvents`, `canView`, `load`, `ownerOf`, `outbox.pending`/`parked`. `requireActive` and the router handlers are async.
- **Isolation.** Joined `report`, `appeal` and `recordEnforcement` need READ COMMITTED, the Postgres default.
- **Options.** `outbox.autoStart: false` becomes `outbox.intervalMs: false`. `busyTimeoutMs` throws `ConfigError`.
- **CLI.** `--db` / `TSKIT_DB` take `postgres://…` or a SQLite path; the CLI imports `pg` from the app's `node_modules`.

## 8. Example apps

**Forum: Postgres through Kysely and `pg`.**

- `DATABASE_URL` defaults to `postgres://postgres:postgres123@localhost:5432/tskit_forum`, a separate database on the Postgres container Coop's compose file starts. Coop's databases are not touched.
- Startup creates the forum tables and runs `migrate`.
- Routes are async and use `db.transaction().execute`, with `submit` after the write. Hooks use `tx ?? db`.
- E2E: the `webServer` command runs `node scripts/reset-db.js && node src/server.js` with `…/tskit_forum_e2e`. `reset-db.js` refuses any database name that doesn't start with `tskit_`.
- Two-process scenario: a second process on port 4101 with the same database; Coop's webhooks go to 4100.
  1. A user posts and reports through 4101.
  2. The moderator decides in Coop.
  3. The removal and the notification show on 4101, and an appeal filed through 4101 is decided once.

**Photos: SQLite through Kysely with `nodeSqlite`** (WAL, `foreign_keys`). `tx(db, fn)` becomes `db.transaction().execute`, and the upload route passes `{ tx }`. E2E keeps `rm -rf .data/e2e`.

Forum must pass 12/12 (with the two-process scenario) and photos 11/11, with and without the R1 Coop prototype. `doctor` and `webhooks replay` take `--db`.

## 9. Dependencies

| Package | Version | Where | License | Why |
| --- | --- | --- | --- | --- |
| kysely | ^0.29.9 (0.29 only; widened after testing each minor) | peer and dev of `@tskit/kysely`; both examples | MIT, no dependencies | first adapter |
| pg | ^8.23.1 | forum; root dev; optional peer of `@tskit/cli` | MIT; transitive: pg-pool, pg-protocol, pg-types, pg-connection-string, pgpass, postgres-array/bytea/date/interval, xtend (MIT), pg-int8, split2 (ISC), pg-cloudflare (MIT, optional) | Kysely's Postgres dialect |
| @types/pg | ^8.23.1 | root dev | MIT | `pg` ships no types |

No SQLite driver is added. Every addition needs mark's approval before installing.

## 10. Test plan

**Conformance suite.** `describeStorageConformance(name, makeStorage)`, exported from `@tskit/testing`. It runs against memory (behaviour only), Kysely+`nodeSqlite` on a temporary file, and Kysely+`pg`. The Postgres run uses `TSKIT_TEST_PG_URL`, a fresh `tskit_test_<random>` database, and `pnpm test:pg`, which must pass before merge; plain `pnpm test` says Postgres was skipped. It covers:

- **Queries:** every `Cond` form; `orderBy`, `desc`, `limit`, `columns`; JSON, booleans, `null` and `seq` > 2^32 round-trips; case-sensitive ids; ISO range comparison; `update`/`delete` return values, and batched `delete`.
- **Inserts:** `onConflict: 'nothing'` on both unique indexes (a resolved report doesn't block a new one).
- **Transactions:**
  - commit and rollback;
  - `join` with `Transaction`, `ControlledTransaction`, and a non-transaction handle (throws);
  - `assertReadCommitted` under REPEATABLE READ throws (Postgres);
  - an app Kysely with `CamelCasePlugin` reads and writes library rows correctly;
  - retry on injected 40001/40P01: 3 attempts, the third failure surfaced.
- **Locks:** `lock()` mutual exclusion with barriers (Postgres), and `lock(…, { timeoutMs })` timing out.
- **Outbox:** `dueOutboxHeads` selects heads by `pos`.
- **Migrations:**
  - `migrate()` is idempotent, and two concurrent runs on a fresh database each apply every migration once (Postgres);
  - `missingMigrations()` on an empty database;
  - the prototype error;
  - `tablePrefix` and `schema`;
  - `dropColumn` of an indexed column on SQLite;
  - a `migrations sql` snapshot per dialect.
- **Dialect detection** through `getExecutor()`, pinned for the installed Kysely.

**Ported tests.** `trust-safety`, `webhook`, `delivery` and `outbox` are ported to `await` and run on memory, SQLite and Postgres. The busy tests are deleted.

**Transactions and `{ tx }`:**

- `submit` in a rolled-back transaction leaves no row; in a committed one, the row is delivered by the next poll or `kick()`.
- Hooks receive `tx`, and the loader sees the uncommitted row (Postgres).
- On SQLite, `submit`, `report` and `isActive` without `tx` inside an open app transaction reject within the timeout, and the app's transaction still commits.
- A joined duplicate report answers `duplicate` without aborting the app's transaction.
- `ready()` after a failed check succeeds once the app has migrated.

**Multi-instance (Postgres only).** Two `TrustSafety` instances on one database. Interleavings are forced with barriers through an injected `testHooks` option (`afterLoad`, `beforeInsert`, `afterClaimRead`, `beforeRecord`, `afterEffects`, `beforeLedgerTx`); no random latency or sleeps.

- **Submit order.** Two submits of one item, with and without `tx`, are interleaved at `afterLoad`/`beforeInsert` around the commit. The version sent last is the one committed last.
- **Claims.** 10 keys with 20 rows each: every row is sent once, each key in `pos` order.
- **Claim against record.** A late record lands between a claim's read and its `UPDATE`. The claim misses, there is no re-send and no second `outbox.parked`, and the next row doesn't overtake.
- **Lease expiry.** One instance is held at `beforeRecord` past its lease. The other re-sends the row once, and the first one's record is fenced off.
- **Copies of one body.** The same body on both instances: the effect runs once and the second answer is `duplicate: true`. With the same delivery id and a failure, both answer 500. A different delivery id goes through the ledger.
- **Crash and limits.** Killing the holder's connection mid-dispatch: the waiter processes it. `lock_timeout` and the `maxConcurrent` cap both answer 500.
- **Different bodies.** Two different bodies for one item (two rule hits; a rule hit and a moderator decision; two Ignores; an Ignore and an accepted appeal), held at `beforeLedgerTx`: one enforcement, one notice, holds reversed once, and the loser's banked content removed.
- **Reports and appeals.** Two concurrent reports: one 201 and one `duplicate`. An appeal decided concurrently is decided once.
- **Clocks.** With an injected 5 s clock offset, outbox order still follows `pos`.

**Queue hook.** A fake queue checks:

- the app's `tx` when joined;
- for library-owned rows: the library's handle with `scheduleIsTransactional`, else a call after commit, exactly once across a retried transaction;
- errors logged and swallowed, unless `scheduleIsTransactional`, where they roll back;
- `drainKey` loops through every due head, and throws when the database is down;
- a retry is scheduled at `nextAttemptAt`;
- `drain({ maxMs })` and `close()` release unsent claims.

**E2E.** Forum on Postgres (12/12) and photos on SQLite (11/11), with and without the R1 prototype, plus `doctor --db` against both.

## 11. Open questions

1. **Queue mode** keeps the library table, which differs from the brief (§1). The owner has to sign off.
2. **Serializing dispatch per item** would close the residual race in §4.3. Recommendation: not now.
3. **Effects inside the ledger transaction (`ctx.tx`).** Recommendation: no, for the deadlock and lock-holding reasons in §1.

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
