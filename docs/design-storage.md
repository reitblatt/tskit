# Design revision: storage

Status: proposed, 2026-12-09. Supersedes [design.md](design.md) §3.6 and the two §7 rows on synchronous storage. Everything else in design.md stands.

The prototype's storage is a synchronous adapter over `node:sqlite`, so that `ts.submit()` could write its outbox row inside the app's own `BEGIN … COMMIT` on a shared connection. That is what `busy()`, `whenIdle`, `whenIdleThen`, `StorageBusyError` and `busyTimeoutMs` exist for. Real apps run Postgres or MySQL through Kysely, Prisma, Drizzle, Knex or Lucid. These are all async, often run as several instances, and sometimes come with a job queue. This revision makes storage async, passes the app's transaction explicitly, and makes the outbox and webhook handling correct across instances.

## 1. Decisions

| Decision | Why |
| --- | --- |
| `Storage` is async. Core ships `sqlStorage(executor)`, which generates its own SQL for Postgres, MySQL and SQLite, and `memoryStorage()` | One SQL implementation is tested against every dialect. An ORM adapter only has to run a SQL string and open a transaction (§2.2) |
| First adapter: `@tskit/kysely`, `kyselyStorage(db)`, an executor of about 40 lines. `kysely` is a peer dependency | Kysely is the first target. Core stays free of dependencies, like the Express and HMA plugins |
| `node:sqlite` stays only behind Kysely's `SqliteDialect`, through a 25-line shim `nodeSqlite(DatabaseSync)` in `@tskit/kysely`. There is no raw `node:sqlite` adapter | Kysely puts a mutex around the single SQLite connection, so transactions don't interleave. A raw adapter would need the `busy()` machinery again. The shim avoids `better-sqlite3`, which has a native build and an install script |
| The transaction is explicit: `ts.submit(ref, data, { tx })`. `report`, `appeal` and `recordEnforcement` take `{ tx }` too | "Saved" then implies "will reach Coop" without any ambient-connection tricks. The adapter knows which handle is a transaction |
| Loaders get the transaction: `load.post(id, { tx })` | On Postgres, a loader on another connection can't see the row the app just inserted in its uncommitted transaction. On SQLite it would deadlock on the connection mutex |
| Without `{ tx }`, a library call runs in a transaction of its own and commits before it returns | This is the natural behaviour for apps without transactions, and for effects |
| Effects run outside library transactions and get no `tx`, as today. They must be idempotent and run at least once | A transaction held across app code invites deadlocks on single-connection SQLite and keeps locks during the app's I/O. The idempotency contract already covers a retry after a crash |
| One concurrency primitive, `tx.lock(name)`: an upsert into one of 1024 rows of `tskit_locks`, held until commit | Portable across all three dialects and testable on SQLite. It serializes claims and ledger writes without per-dialect `SKIP LOCKED` or advisory-lock code |
| Outbox rows are claimed with a lease (`lease_until`, `claim_token`). The outcome is recorded only if the claim token still matches | A crashed instance's rows are re-sent after the lease ends, and a late outcome can't overwrite a newer attempt. Delivery stays at least once (R7) |
| Copies of one webhook body are serialized across instances with a lease row (`tskit_leases`), not an in-process map | This keeps today's "copies of one body one at a time" rule when instances sit behind a load balancer |
| Every outbox row is written to the library table. The queue hook only replaces the poller as the trigger (`schedule(job, { tx })`) | The R3 code reads the item's version history from the outbox, report and appeal status follow delivery, and `doctor` shows parked rows. A queue can't hold any of that |
| Schema: versioned migrations generated per dialect from one definition in core. `migrate(storage)` and `tskit migrate` apply them; `tskit migrations sql` prints them for other migration tools. `ts.ready()` checks the schema | Apps keep their own migration tool; the library never runs DDL on its own at startup |
| Columns are snake_case, with `tskit_` as the default table prefix (`tablePrefix`). The reserved words `by`, `user` and `key` become `decided_by`, `user_id` and `order_key` | Operators can query the tables without quoting identifiers |
| `seq` stays as `nextSeq()` (wall clock × 1000, monotonic within one process) | It only orders R3 decisions against submissions. Clock skew between instances is milliseconds, while decisions are seconds apart (§4.5) |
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
  insert<T extends TableName>(table: T, row: Tables[T]): Promise<void>;
  get<T extends TableName>(table: T, id: string): Promise<Tables[T] | undefined>;
  find<T extends TableName>(table: T, where: Where<Tables[T]>, opts?: FindOptions<Tables[T]>): Promise<Tables[T][]>;
  count<T extends TableName>(table: T, where: Where<Tables[T]>): Promise<number>;
  /** Returns the number of rows changed. `where` must not be empty. */
  update<T extends TableName>(table: T, where: Where<Tables[T]>, patch: Partial<Tables[T]>): Promise<number>;
  delete<T extends TableName>(table: T, where: Where<Tables[T]>): Promise<number>;
  /** Pending outbox rows that are first in their order_key, due, and not leased. Optionally for one key. */
  dueOutboxHeads(now: number, limit: number, key?: string): Promise<OutboxRow[]>;
}

export interface StorageTx extends StorageOps {
  /** Serializes with every other transaction that locks the same name, until commit or rollback. */
  lock(name: string): Promise<void>;
}

export interface Storage<Tx = unknown> extends StorageOps {
  /**
   * Runs `fn` in a new transaction. With `join` (an app transaction handle), it runs inside that
   * transaction and neither commits nor rolls back. A `join` that isn't a transaction handle of
   * this storage throws a TypeError.
   */
  transaction<R>(fn: (tx: StorageTx) => Promise<R>, opts?: { join?: Tx }): Promise<R>;
  /** Applies pending library migrations; returns the ids applied. */
  migrate(): Promise<string[]>;
  /** Migration ids this version needs that the database doesn't have. */
  missingMigrations(): Promise<string[]>;
}
```

`StorageOps` on `Storage` itself runs each statement in autocommit. `Tables` keeps today's row types, plus the new outbox columns `leaseUntil` and `claimToken` and the webhook column `finishedAt` (§3). The SQL implementation maps camelCase fields to snake_case columns.

### 2.2 `SqlExecutor` and `sqlStorage` (core)

```ts
export type SqlDialect = 'postgres' | 'mysql' | 'sqlite';
export interface SqlExecutor<Tx = unknown> {
  readonly dialect: SqlDialect;
  /** One statement with positional parameters ($1 for Postgres, ? otherwise). Runs on `tx` when given. */
  query(sql: string, params: unknown[], tx?: Tx): Promise<{ rows: Record<string, unknown>[]; affected: number }>;
  transaction<R>(fn: (tx: Tx) => Promise<R>): Promise<R>;
  isTransaction(handle: unknown): handle is Tx;
}
export function sqlStorage<Tx>(executor: SqlExecutor<Tx>, opts?: { tablePrefix?: string }): Storage<Tx>;
```

`sqlStorage` quotes every identifier and encodes values per dialect:

- JSON as text.
- Booleans as `true`/`false` on Postgres and `1`/`0` elsewhere. `node:sqlite` can't bind booleans.
- Bigints are decoded with `Number()`, because `pg` returns `int8` as a string. Values stay below 2^53.

`lock(name)` runs `INSERT INTO tskit_locks (bucket) VALUES (fnv1a(name) % 1024)`, with `ON CONFLICT (bucket) DO UPDATE SET bucket = excluded.bucket` (Postgres, SQLite) or `ON DUPLICATE KEY UPDATE bucket = bucket` (MySQL). It must be the first statement in its transaction, so that a waiter's later reads see what the previous holder committed. That matters on MySQL, whose REPEATABLE READ takes its snapshot at the first plain read.

A Prisma, Drizzle, Knex or Lucid adapter is only an executor. Prisma's, for example, is `query = (sql, p, tx) => (tx ?? prisma).$queryRawUnsafe(sql, ...p)` (or `$executeRawUnsafe` for the count), `transaction = (fn) => prisma.$transaction(fn)`, and `isTransaction` checks for an interactive-transaction client. Only Kysely and memory ship now.

### 2.3 `@tskit/kysely`

```ts
export function kyselyStorage(db: Kysely<any>, opts?: { tablePrefix?: string; dialect?: SqlDialect }): Storage<Transaction<any>>;
export function nodeSqlite(db: DatabaseSync): SqliteDatabase;   // for `new SqliteDialect({ database: nodeSqlite(db) })`
```

- `query` runs `(tx ?? db).withoutPlugins().executeQuery(CompiledQuery.raw(sql, params))`. `withoutPlugins()` stops an app's `CamelCasePlugin` from rewriting the result rows.
- `transaction` runs `db.withoutPlugins().transaction().execute(fn)`.
- `isTransaction(h)` checks `h?.isTransaction === true`, so `Transaction` and `ControlledTransaction` both pass, and passing the root `db` as `tx` throws.
- The dialect comes from `db.getExecutor().adapter` (its class name). `opts.dialect` overrides it when a wrapped adapter hides it.
- `nodeSqlite` adapts `StatementSync` to Kysely's `SqliteDatabase`: `reader` is `stmt.columns().length > 0` (true for `RETURNING`), and `all`, `run` and `iterate` spread the parameter array. The app sets `PRAGMA journal_mode = WAL` and `busy_timeout`.

### 2.4 `memoryStorage()`

Each transaction works on a copy of the tables and swaps it in on commit. A single async mutex runs one transaction at a time, and an autocommit write waits for it. `lock()` does nothing, since the mutex already serializes. `join` takes a handle that `memoryStorage().transaction()` created, which lets tests write "app" rows and library rows in one transaction. Two `TrustSafety` instances on one `memoryStorage()` are the cheap multi-instance test.

### 2.5 Transaction model

```ts
await db.transaction().execute(async (tx) => {
  const post = await tx.insertInto('posts').values(row).returningAll().executeTakeFirstOrThrow();
  await ts.submit(ts.ref('post', post.id), undefined, { tx });  // loader runs with { tx }; or pass the data
});
```

`submit(ref, data?, { tx }?) → Promise<OutboxRow>`:

1. Check the entity.
2. Load the data, `data ?? await load[entity](id, { tx })`. If nothing loads, throw `TsError('not_found')`.
3. Map the data with `toCoopItem`.
4. `storage.transaction(async (t) => { insert outbox row; await schedule?.(job, { tx }) }, { join: tx })`.
5. Without `tx`, kick the outbox at once. With `tx`, the row is sent by the next poll after the commit (`intervalMs`, 1 s by default), or straight away if the app calls `ts.outbox.kick()` after committing.

A rejection inside the app's transaction callback rolls the app's write back, so a failed `submit` leaves neither the app row nor the outbox row.

- **No `tx` given.** The library commits its own transaction (autocommit). The outbox row is saved even if the app's later write fails, so Coop may then get a version the app never kept. The next submit corrects it.
- **Pitfall.** On SQLite, calling a library method without `{ tx }` while the app's Kysely transaction is open waits for the connection mutex that transaction holds, so it deadlocks. The adapter logs a warning naming this cause once a library statement has waited 5 s for the connection. On Postgres the same call goes to another pool connection: it doesn't deadlock, but it isn't atomic with the app's write either.
- **Effects.** `ts.submit()` inside an effect handler, without `tx`, works as above. The `byEffect` mark still comes from `AsyncLocalStorage` (R3, §6).

## 3. Schema and migrations

Each table is `<prefix><name>` (the prefix defaults to `tskit_`). Every table has a primary key `id varchar(64)` except where noted.

| Table | Columns (beyond `id`) | Indexes |
| --- | --- | --- |
| `outbox` | `seq` bigint, `kind` str, `order_key` str, `ref_id` str?, `payload` json, `status` str, `attempts` int, `next_attempt_at` bigint, `lease_until` bigint default 0, `claim_token` str?, `last_error` text?, `created_at` iso, `delivered_at` iso?, `by_effect` bool | (`status`, `order_key`, `seq`); (`order_key`, `seq`); (`status`, `delivered_at`) |
| `webhook_events` | `event_id` str, `hash` char(64), `delivery_id` str?, `kind` str, `ref` str?, `body` text, `signature` text?, `received_at` bigint, `processed_at` bigint?, `finished_at` bigint?, `outcome` text?, `error` text?, `banked` json? | `hash`; `event_id`; `delivery_id`; `received_at` |
| `enforcements` | `ref`, `effect`, `coop_action_id`?, `policies` json, `decided_by`, `actor`?, `reason` text?, `subject`?, `state`?, `appealable` bool, `banked` json?, `event_hashes` json?, `created_at` iso, `reversed_at` iso?, `seq` bigint, `reversed_seq` bigint? | (`ref`, `reversed_at`); `subject` |
| `reports` | `reporter`, `target`, `policy`, `details` text, `status`, `coop_report_id`?, `resolution`?, `created_at` iso, `resolved_at` iso? | (`reporter`, `created_at`); (`target`, `status`) |
| `appeals` | `enforcement_id`, `user_id`, `reason` text, `status`, `created_at` iso, `decided_at` iso? | `enforcement_id`; `user_id` |
| `notifications` | `seq` bigint, `user_id`, `kind`, `message` text, `link` text?, `ref`?, `created_at` iso, `read_at` iso? | (`user_id`, `seq`); (`user_id`, `read_at`) |
| `leases` | `name` str (primary key, no `id`), `owner` str, `expires_at` bigint | |
| `locks` | `bucket` int (primary key, no `id`) | |
| `migrations` | `id` str, `applied_at` iso | |

Column types by dialect:

| Type | Postgres | MySQL 8 | SQLite |
| --- | --- | --- | --- |
| str | `text` | `varchar(255)` | `TEXT` |
| text, json | `text` | `longtext` | `TEXT` |
| iso | `text COLLATE "C"` | `varchar(32)` | `TEXT` |
| bigint, int | `bigint`, `integer` | `bigint`, `int` | `INTEGER` |
| bool | `boolean` | `tinyint(1)` | `INTEGER` |

Notes on the types:

- MySQL tables are created `DEFAULT CHARSET utf8mb4 COLLATE utf8mb4_bin`. Ids are case-sensitive base64url, and MySQL's default collation would treat `ob_aB` and `ob_Ab` as the same id.
- Timestamps stay ISO strings, as today. The `C` collation on Postgres and the binary one on MySQL make string comparison match time order (pruning compares `delivered_at`). A locale collation may not.
- JSON is stored as text: the library never queries inside it, and it reads back the same way in every dialect.

Migrations:

- **Source.** A list of `{ id: '0001_init', steps: Step[] }`, where `Step` is one of `createTable`, `addColumn` or `createIndex`. Core compiles them to DDL per dialect and prefix. Each migration ends with `INSERT INTO <prefix>migrations`.
- **`migrate(storage)` / `tskit migrate --db <url>`.** Applies the missing migrations in order. On Postgres and SQLite each migration runs in a transaction after `lock('migrate')`. On MySQL DDL commits implicitly, so the runner must be a single process (a deploy step). The examples call `migrate` at startup.
- **`tskit migrations sql --dialect postgres|mysql|sqlite [--prefix tskit_] [--since 0001_init]`.** Prints the SQL, to commit into Prisma, Drizzle, Knex, Lucid or Flyway migrations. Both routes leave the same `migrations` rows, so a database migrated either way passes `ts.ready()`.
- **`ts.ready()`.** Rejects with "missing tskit migrations: …; run `tskit migrate` or apply `tskit migrations sql`". `tskitRouter` awaits it before its first request, and the poller before its first claim. Construction stays synchronous.
- **Prototype data.** The `sqliteStorage` tables are not migrated: the packages are unreleased, and both examples start from fresh databases.

## 4. Multi-instance correctness

### 4.1 Locks

The library opens these transactions, each taking exactly one lock as its first statement:

| Transaction | Lock |
| --- | --- |
| outbox claim | `outbox` |
| report insert | `report:<reporter>:<target>` |
| appeal insert | `appeal:<enforcementId>` |
| ledger write for a decision (action, dismiss, appeal decision) | `ref:<refKey>` |
| lease acquire | `lease:<name>` |
| migration | `migrate` |

With one lock per transaction, library transactions can't deadlock with each other. Names hash into 1024 buckets, so the table stays bounded, and a collision only serializes two short transactions.

An app transaction joined through `{ tx }` takes a lock only from `report`, `appeal` or `recordEnforcement`. Two such calls in one app transaction can take two buckets; Postgres and MySQL detect any resulting deadlock and abort one transaction. `submit` takes no lock, so an app transaction that only submits never waits on the library.

### 4.2 Outbox

**Claim.** A claim takes up to `batch` rows (default 20), optionally for one key:

1. Outside a transaction, `dueOutboxHeads(now, 1)`. If nothing is due, stop: an idle poll takes no lock.
2. In a transaction, after `lock('outbox')`:
   1. Read `heads = dueOutboxHeads(now, batch, key?)`. These are pending rows with `next_attempt_at <= now` and `lease_until < now`, and with no pending row of the same `order_key` and a lower `seq` (correlated `NOT EXISTS`, the same SQL in all three dialects).
   2. For each head, `update({ id }, { claimToken: t, leaseUntil: now + leaseMs, attempts: attempts + 1 })`.

A head that another instance has leased fails `lease_until < now`. The rows behind it fail `NOT EXISTS`. Its whole key therefore waits, which keeps per-key order across instances.

**Send.** The send runs outside any transaction. `leaseMs` defaults to 60 s, three times the Coop client's 20 s timeout, and `createTrustSafety` rejects a `leaseMs` below twice that timeout.

**Record.** In a transaction:

1. `update({ id, claimToken: t }, { status, attempts, nextAttemptAt, lastError, deliveredAt, claimToken: null, leaseUntil: 0 })`.
2. If one row changed, do the report or appeal status bookkeeping (`onDelivered`, `onParked`) in the same transaction. If none changed, the lease ran out and another instance owns the row: log it and stop.
3. A recording error is retried with backoff. If it never succeeds, the lease runs out and the row is sent again (at least once, R7).

**Attempts.** `attempts` is incremented at claim, so a row being sent counts as "handed to Coop at least once". That is what `sentRows()` needs, and it replaces the in-process `#sending` set.

**Crashes.** A crash between claim and record leaves a row whose lease ends. Another instance then sends it again, with the incremented `attempts` already counting toward `maxAttempts`.

### 4.3 Webhooks: copies of one body, one at a time

`R3Guard.serialize(hash, deliveryId, arrivedAt, run)` (§6):

1. **Acquire the lease** `wh:<hash>`. In a transaction, after `lock('lease:wh:<hash>')`:
   - If the lease row is missing, insert it.
   - If it has expired, take it over.
   - Otherwise it is held: retry after 25 ms, backing off to 250 ms, for up to `webhooks.waitMs` (default 30 s), then answer 500 so Coop retries.
   - The lease lasts 60 s and the holder renews it every 20 s.
2. **Reuse an earlier copy's answer.** Look for a `webhook_events` row with the same `hash`, the same `delivery_id` (both NULL counts as the same), and `finished_at >= arrivedAt`. If there is one, a copy that was in flight when this one arrived has finished, so answer as it did:
   - 200 with `duplicate: true` if it succeeded;
   - 500 if it failed, so that a duplicate of a failing delivery fails too.

   This reproduces today's in-process rule from stored rows. `finished_at` is set when processing ends, successfully or not, and exists for this check only.
3. **Process.** Otherwise, process the body (unchanged: dedupe by delivery id and body → dispatch), then release the lease (`delete({ name, owner })`).

A copy under another delivery id waits, then goes through the ledger, as today. The delivery-id lookup and the row insert stay in one transaction, without a lock: the lease already serializes copies of one body, and a different body under a reused id is processed on its own anyway.

### 4.4 Effects and ledger writes

The order of dispatch is unchanged:

1. R3 guards (read-only).
2. HMA banking.
3. Effects (`then` included), outside any transaction.
4. One transaction, after `lock('ref:<refKey>')`, that writes everything else: superseding and reversing, the enforcement insert or `event_hashes` append, notifications and report resolution.
5. Events are emitted after commit. Today `notification.created` fires before commit; that is fixed in passing.

An appeal decision writes in a transaction after `lock('ref:<enforcement.ref>')`, and re-reads the appeal's status inside it, so two instances can't both decide it.

Effects run at least once. They are skipped only when the ledger or the copy rules (§4.3) say the decision was already applied, so across instances they run about once.

### 4.5 Sequence numbers

`nextSeq()` stays per process. `seq` orders enforcements, item submissions and notifications, and every comparison that uses it is R3 code: the ordering guard, the Ignore version scope, and report resolution "before the next version".

- **Within one item.** Two instances editing the same item are serialized by the app's own row lock on that item, so their `seq` order is their commit order, give or take clock skew.
- **Across instances.** The guarantee holds while instance clocks agree to within a few milliseconds (NTP).
- **Notifications.** Their `seq` order is newest-first display only.

A counter row in the database would be strictly monotonic. It would also put a lock inside every app transaction that submits, held until that transaction commits.

### 4.6 SQLite

On SQLite, multi-instance means several processes on one file. `lock()` is a write, so it takes the database write lock at the start of the transaction. Other processes wait for it through `busy_timeout`, so correctness holds. The intended deployment is still one process per SQLite file; several instances should use Postgres or MySQL.

## 5. Outbox draining

```ts
outbox?: {
  intervalMs?: number | false;   // poller; default 1000. false: no timers (serverless/cron)
  batch?: number;                // rows per claim; default 20
  leaseMs?: number;              // default 60_000
  backoffMs?: number[]; maxAttempts?: number;   // unchanged
  /** Queue mode: called whenever a key has work due at `runAt`. `tx` is set when it runs inside the app's transaction. */
  schedule?: (job: { key: string; runAt: number }, opts: { tx?: unknown }) => Promise<void>;
  sweepMs?: number;              // poller interval when `schedule` is set; default 60_000
}
ts.drain(opts?: { maxMs?: number }): Promise<{ delivered: number; parked: number; remaining: number }>
ts.outbox.drainKey(key: string): Promise<{ delivered: number; nextRunAt: number | null }>
ts.outbox.kick(): void
```

There are three ways to drain the outbox:

- **Poll (default).** Every instance runs the claim loop every `intervalMs`. The idle pre-check (§4.2) keeps a quiet poll to one indexed read. Library-own commits (`submit` without `tx`, reports, appeals, webhooks) kick it at once.
- **Manual.** With `intervalMs: false`, nothing runs on a timer. A cron job or a serverless handler calls `await ts.drain({ maxMs })`, which claims and sends until nothing is due or the time is up, and `await ts.prune()`.
- **Queue.** With `schedule` set, the library calls it:
  - after each outbox insert (`runAt: now`, with the app's `tx` when there is one);
  - after a retryable failure (`runAt: nextAttemptAt`).

  The app's job calls `await ts.outbox.drainKey(job.key)`, which claims and sends the heads of that key. The job doesn't throw to make the queue retry: retries and backoff belong to the library. The poller still runs every `sweepMs` as a safety net.

  A queue that shares the database (pg-boss, graphile-worker) enqueues with `tx`, so the job and the row commit together. A queue that doesn't (BullMQ) can't do that: a job that runs before the commit finds nothing and ends. The app should delay the job past its usual transaction length, and the sweep picks up anything left.

## 6. R3 isolation

Everything that exists only because Coop sends no delivery or decision id and signs no timestamp moves, unchanged, to `packages/core/src/r3/`. The rest of the code reaches it only through this interface:

```ts
export interface R3Guard {
  serialize(hash: string, deliveryId: string | null, arrivedAt: number, run: () => Promise<WebhookResult>): Promise<WebhookResult>;
  /** Byte-identical-body duplicate, replay refusal after reversal, and "moderator decision stands". Null to proceed. */
  checkAction(event: ModerationEvent, row: WebhookEventRow, refKey: string): Promise<{ outcome: string; refused?: string } | null>;
  /** For an Ignore about an older version: which holds and reports it may touch. Null when it is about the latest. */
  ignoreScope(event: ModerationEvent, refKey: string): Promise<{ version: number; next: number } | null>;
  bankedByFailedAttempt(row: WebhookEventRow, refKey: string): Promise<EnforcementRow['banked']>;
  /** AsyncLocalStorage mark: item versions submitted while an effect runs are the library's. */
  runAsEffect<R>(fn: () => R): R;
  isEffect(): boolean;
}
```

It contains `#olderVersion`, `#isVersion`, `sameItemVersion` and the Coop field coercion it compares with, `seqOf`/`reversedSeqOf`, `nextSeq`, `eventIdFor`, the `eventHashes` bookkeeping and the lease-based serialization (§4.3).

The port is mechanical. Decisions, outcome strings and events stay the same. Today's webhook, trust-safety and delivery tests are the specification, ported only to `await`.

R3-only state, for a later migration to drop:

- `enforcements.event_hashes`, `seq`, `reversed_seq`;
- `outbox.by_effect`;
- `webhook_events.hash`, `finished_at`, `banked`;
- the `leases` table.

Once Coop signs a delivery id and a timestamp, the replacement is a unique index on `delivery_id` plus a timestamp window, and the ledger orders decisions by Coop's own time.

## 7. API changes, deletions, and notes for app developers

Deleted:

- `storage-sqlite.ts` and the `sqliteStorage` export.
- From `storage.ts`: `StorageBusyError`, `assertTimeout`, `whenIdle`, `whenIdleThen`, `Storage.busy`.
- From the outbox: `busyTimeoutMs`, the `#record` wait loop, the `#sending` set, the idle-checked `#due`.
- From `TrustSafety`: the `busyTimeoutMs` option and its validation, the `#write` idle wrapper, the idle wait in `#runEffect`, and `submit`'s refusal of async loaders.
- The `delivery.test.ts` cases on busy connections (from "throws synchronously, rolling back…" to "…past busyTimeoutMs"). They are replaced by the transaction tests in §10.
- In design.md, §3.6's synchronous contract and the §7 rows "Storage interface is synchronous" and "The outbox reads and library writes wait…". For now §3.6 carries a pointer to this document; the text is removed with the implementation.

Migration notes (all breaking; the packages are unreleased):

- **Storage.** `storage: sqliteStorage(db)` becomes `storage: kyselyStorage(db)`. For SQLite, build the Kysely instance as `new Kysely({ dialect: new SqliteDialect({ database: nodeSqlite(new DatabaseSync(path)) }) })`. Run `await migrate(storage)` or `tskit migrate` before starting.
- **Submitting.** `ts.submit(ref)` inside `BEGIN … COMMIT` becomes `await ts.submit(ref, data?, { tx })` inside `db.transaction().execute(async (tx) => …)`. Always pass `tx` inside a transaction: on SQLite, leaving it out deadlocks (§2.5).
- **Loaders.** They receive `(id, { tx })` and must query through `tx` when it is set.
- **Async methods.** These now return promises: `status`, `me`, `isActive`, `enforcementsFor`, `enforcement`, `reportsBy`, `inbox(u).list`/`unreadCount`, `notify`, `webhookEvents`, `outbox.pending`/`parked`/`sentRows`/`lastSent`. `requireActive` and the `tskitRouter` handlers are async.
- **Options.** `outbox.autoStart: false` becomes `outbox.intervalMs: false`. `busyTimeoutMs` is gone; passing it throws `ConfigError` so stale configs fail loudly. `ts.storage.find` takes a `Where` with the same equality form as before.
- **CLI.** `--db` / `TSKIT_DB` take a URL: `postgres://…`, `mysql://…`, or a SQLite file path. The CLI imports `pg` or `mysql2` from the app's `node_modules` when the URL needs it.
- **Several instances.** Use Postgres or MySQL. Every instance may run the poller; no leader election is needed.

## 8. Example apps

**Forum: Postgres through Kysely and `pg`.**

- `DATABASE_URL` defaults (in `.env.example`) to `postgres://postgres:postgres123@localhost:5432/tskit_forum`, on the Postgres container Coop's compose file starts. It is a separate database; Coop's databases are not touched.
- `src/db.js` creates the forum tables with `CREATE TABLE IF NOT EXISTS` and runs `migrate(storage)`.
- Routes become async and use `db.transaction().execute(async (tx) => { …; await ts.submit(ref, undefined, { tx }) })`. Loaders and relations use `tx ?? db`.
- E2E: the `webServer` command runs `node scripts/reset-db.js && node src/server.js` with `DATABASE_URL=…/tskit_forum_e2e`. `reset-db.js` drops and recreates the database through the `postgres` maintenance database. It refuses any database name that doesn't start with `tskit_`, which guards Coop's databases.

**Photos: SQLite through Kysely with `nodeSqlite`.**

- WAL, `foreign_keys` and `busy_timeout` are set as PRAGMAs.
- `tx(db, fn)` becomes `db.transaction().execute`, and the upload route passes `{ tx }`.
- E2E keeps `rm -rf .data/e2e`.

Both suites must stay 11/11, with and without the R1 Coop prototype. `doctor` and `webhooks replay` in the READMEs take `--db "$DATABASE_URL"` (forum) and `--db .data/photos.sqlite` (photos).

## 9. Dependencies

| Package | Version | Where | License | Why |
| --- | --- | --- | --- | --- |
| kysely | ^0.29.9 | peer and dev of `@tskit/kysely`; dependency of both examples | MIT, no dependencies | the first adapter target |
| pg | ^8.23.1 | forum dependency; root dev (Postgres tests); optional peer of `@tskit/cli` | MIT; transitive: pg-pool, pg-protocol, pg-types, pg-connection-string, pgpass, postgres-array/bytea/date/interval, xtend (MIT), pg-int8, split2 (ISC), pg-cloudflare (MIT, optional) | Kysely's Postgres dialect needs it |
| @types/pg | ^8.23.1 | root dev | MIT | `pg` ships no types |

No SQLite driver is added (`node:sqlite` through the shim). `mysql2` is not added yet: see open question 1. Every addition needs mark's approval before it is installed.

## 10. Test plan

**Adapter conformance suite.** `describeStorageConformance(name, makeStorage)`, exported from `@tskit/testing` (vitest as an optional peer), so future adapters run the same suite. It runs against:

- `memoryStorage()`;
- Kysely with `nodeSqlite` on a temporary file;
- Kysely with `pg` on `TSKIT_TEST_PG_URL`, in a fresh `tskit_test_<random>` database dropped afterwards. This runs in `pnpm test:pg`. Plain `pnpm test` runs memory and SQLite only and prints that Postgres was not run. `test:pg` must pass before merging.

It covers:

- every `Cond` form;
- `orderBy`, `desc`, `limit` and `columns`;
- round-trips: JSON, booleans, `null`, `seq` > 2^32;
- case-sensitive ids (`a` ≠ `A`);
- ISO range comparison;
- commit and rollback;
- `join`: library rows roll back with the app's transaction; they are visible inside it and invisible outside it before commit (Postgres; SQLite serializes);
- `join` with a non-transaction handle throws;
- `lock()` mutual exclusion: a second transaction blocks until the first commits;
- `dueOutboxHeads` per-key head selection;
- `migrate()` idempotent, `missingMigrations()`, `tablePrefix`;
- `tskit migrations sql` snapshot per dialect.

**Ported unit tests.** The `trust-safety`, `webhook`, `delivery` and `outbox` tests are ported to `await` and run against memory and SQLite, plus Postgres under `test:pg`. The busy-connection tests are deleted. Behaviour assertions stay as they are (the R3 specification).

**Transactions.** Against SQLite and Postgres:

- `submit` inside a rolled-back Kysely transaction leaves no row and sends nothing;
- inside a committed one, it is delivered by the next poll and by `kick()`;
- the loader receives `tx` and sees the uncommitted row (Postgres);
- the SQLite deadlock pitfall logs its warning (with a short test threshold).

**Multi-instance.** Two `TrustSafety` instances on one database (Postgres, and SQLite with two Kysely instances on one file):

- 200 rows over 10 keys, drained concurrently with random send latency: each row is sent exactly once and each key in `seq` order;
- an instance dies mid-send (its lease ends): the row is re-sent once, and the stale outcome is fenced off;
- one action body delivered to both instances at once: the effect runs once, and the second answer is `duplicate: true`;
- the same delivery id failing on both: both answer 500;
- a different delivery id: judged by the ledger;
- concurrent Ignore copies without a delivery id: processed once;
- two reports by the same reporter on two instances: one 201, one `duplicate`;
- an appeal decided concurrently: decided once.

**Queue hook.** A fake queue records `schedule` calls (with `tx` when joined). The job's `drainKey` delivers. A job that runs before the commit finds nothing, and the sweep delivers the row later. A retryable failure schedules at `nextAttemptAt`.

**E2E.**

- Forum on Postgres and photos on Kysely/SQLite: 11/11 each, with and without the R1 prototype.
- `tskit doctor --db` against both.
- Optional: open question 6.

## 11. Open questions

1. **MySQL.** Test it now, with `mysql2` (MIT; transitive deps MIT/ISC) as a root dev dependency and `pnpm test:mysql` against a `mysql:8.4` container? Or ship the dialect marked untested? Recommendation: test it now; otherwise the brief's "MySQL" is a claim without evidence.
2. **Effects inside the ledger transaction.** Should effects get `ctx.tx` inside the decision's ledger transaction, making effect and ledger atomic, instead of staying at least once (§1)? Recommendation: not now. It needs loaders and effects to use `tx` everywhere, and it deadlocks single-connection SQLite when they don't.
3. **Claim contention.** All claims serialize on one lock bucket. At the outbox volume of app writes this costs milliseconds. Should a per-dialect `FOR UPDATE SKIP LOCKED` claim be designed now, or added when a deployment needs it?
4. **Clock skew.** Is the cross-instance skew assumption for `seq` (§4.5) acceptable until R3 is fixed, or should `seq` come from the database clock (`clock_timestamp()` / `NOW(6)` / `julianday`) at the cost of a round trip per submit?
5. **Postgres schema.** Is the table prefix enough, or should a Postgres schema (`tskit.outbox`) be an option too?
6. **Two-process E2E.** Add a forum E2E variant with two app processes on one database: Coop calls one port, and the test drives the other.
7. **`kysely` peer range.** Kysely is 0.x, so a minor release can break. Use `^0.29.9` and widen after testing each minor?
