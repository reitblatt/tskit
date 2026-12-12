# Design revision: storage and integration

Status: proposed, 2026-12-09 (revision 6). Supersedes [design.md](design.md) §3.6 and the two §7 rows on synchronous storage; everything else in design.md stands. Revision 5 (a3fa738) went through five review rounds; the parts of it that survive are kept here as decisions and cited by section (`r5 §n`) where its reasoning is unchanged.

Revision 5 made storage async and the library's outbox correct across instances. Its hardest problems (claim fences, per-key `pos` order, leases, drain time limits, the queue `schedule` hook) all came from the library owning delivery to Coop. Apps already have a mechanism for "after this commits, push the row somewhere": a job queue, their own outbox, or CDC, with retries, dead letters and dashboards they chose. Revision 6 splits the integration by who should own each part:

| | What | Owner |
| --- | --- | --- |
| **Common, nothing to reuse in the app** | entity → Coop item mapping; `tskit sync`; webhook verify, normalize, dedupe and the R3 workarounds; the enforcement ledger (which Coop decision caused which app effect, so appeals undo it); report and appeal flows and their UI | library, in a few small tables |
| **Common, the app already has it** | getting changed items to Coop (§3); delivering notices (§5); applying migrations (§7.2); user status and suspension (effects, as today) | app; the library exposes one idempotent call or event and a minimal fallback |
| **Framework-specific, thin** | HTTP mounting, the current user, the transaction handle | adapter: `@tskit/express`, `@tskit/kysely` (§9) |

Supported and tested: Postgres (any number of instances, a connection pool) and SQLite through Kysely (one process and one Kysely instance per file). MySQL stays out of scope (r5 §12 lists the traps).

## 1. Decisions

| Decision | Why |
| --- | --- |
| **`ts.syncItem(ref)`** loads the item's current data and sends it to `/items/async`. Idempotent; the app calls it from whatever runs its other after-commit work | A job that carries only the ref and loads at send time makes duplicates harmless and order mostly irrelevant, and works with any queue (§3) |
| **`ts.enqueueSync(ref, { tx })`** is the built-in fallback for apps with no queue: an upsert on the item's row in the app's transaction, drained by a poller. No versions, no per-key order, no lease tokens | A durable "this ref is dirty" flag is all a ref-only sync needs (§3.3) |
| Items, reports and appeals share one delivery-state shape (`next_attempt_at`, `claimed_until`, `attempts`, `last_error`) and one claim statement | One mechanism to get right and test; the claim holds a row for one sender at a time (§3.3) |
| The library's outbox, its `schedule` hook and queue mode are removed | Superseded by the two calls above (§11) |
| Concurrent syncs of one item are prevented where cheap (the fallback's claim; pg-boss `stately`; BullMQ `keepLastIfActive`), not by the library across arbitrary queues. Reordering inside Coop remains | Closing it fully needs Coop version numbers; the next sync corrects a stale send (§3.4) |
| Reports and appeals carry their own delivery state on their rows, inserted due now and sent by the poller (or `ts.deliver()` from cron) | They are one-shot user actions whose status the UI shows; a second job type in the app's queue would add wiring and no benefit (§4) |
| Retryable failures retry forever at the last backoff step (10 min). Only 400, 413 and 422 park; 401/403 retry and raise `delivery.misconfigured`. No `maxAttempts` | An outage, a rotated API key or Coop's eventually consistent item types (just after `tskit sync`) mustn't drop items or reports (§3.2) |
| Notifications are a `notify` hook called inside the ledger transaction, in a savepoint, with `{ tx, afterCommit }`. Default `inboxNotify()` (today's table and `<ts-notifications>`); `notify: false` opts out | Apps have their own channels; an app that does nothing still tells users about decisions and appeals (statements of reasons, DSA Art. 17) (§5) |
| R3 keeps one row per item, `items`, with the last sent version's hash and sequence number. It replaces the outbox's version history | Enough for the ordering guard and a degraded Ignore scope; no new R3 machinery (§8) |
| Migrations: `tskit migrations sql` is the documented path; the runner (`migrate`, `tskit migrate`) stays because it is ~40 lines over the same compiler | Apps apply schema with their own tool; the runner serves examples and quick starts |
| The JSON API's route table moves from `@tskit/express` into core as `ts.http.handle(req)` | A non-Express adapter is then ~40 lines of request mapping (§9) |
| Kept from revision 5 unchanged: async `Storage`, `sqlStorage(executor)`, `@tskit/kysely`, `nodeSqlite`, `memoryStorage`, `{ tx }` on hooks and methods, `ts.in(tx)`, hooks get a handle with the app's plugins, `await ts.ready()`, native transaction-scoped locks, READ COMMITTED library transactions with 3 attempts, joined-isolation checks for `report`/`appeal`/`recordEnforcement`, unique indexes for duplicate reports and appeals, the 5 s bound on single-connection storages, PGlite rejected, effects outside transactions, R3 copy serialization with the Postgres dispatch transaction and its deadline, ledger re-checks under `ref:`, `tablePrefix`/`schema`, `nextSeq()` | Their reasons didn't depend on the outbox (r5 §1–§4) |

## 2. Storage (unchanged from revision 5 except as listed)

The interfaces are r5 §2.1–§2.4 with these changes:

```ts
export type LockKind = 'ref' | 'wh' | 'migrate';          // 'item' and 'outbox' are gone
// StorageOps loses dueOutboxHeads(). Tables lose `outbox`; gain `items` (§7.1).
// The `identity` column type (outbox.pos) is gone.
```

Kept as specified in r5: `Storage`, `StorageTx` (`lock`, `savepoint`, `handle`), `SqlExecutor`, `sqlStorage`, `kyselyStorage` and its dialect detection, `nodeSqlite`, `memoryStorage`, the transaction model (r5 §2.5) minus `submit`, the single-connection rules (5 s bound on connection waits and on hooks inside a transaction; on SQLite each hook call inside a library transaction gets its own handle, refused once the call returns or times out, so a hook that outlived its bound can't write into the transaction the library carries on with (and a library transaction's handle is refused once it ended); library SQL through such a handle (a hook's `ts.<method>(…, { tx })` still running) is refused too; for the app's own queries Kysely checks this when it compiles a query, so a precompiled `executeQuery` isn't covered, and an app's own joined transaction is passed to hooks as is), the Postgres pool note (`webhooks.maxConcurrent + 2` connections beyond the app's peak), readiness.

Joined isolation: `enqueueSync` accepts any level (it is one upsert; under REPEATABLE READ or SERIALIZABLE any concurrent write to the item's row, whether another enqueue, a poller claim or finish, or `syncItem`'s writes, can raise 40001, which the app retries like its own write). `report`, `appeal` and `recordEnforcement` accept READ COMMITTED or SERIALIZABLE, as in r5. Read-only methods accept any level.

## 3. Item sync

### 3.1 Interface

```ts
interface TrustSafety {
  /** Loads `ref` now and sends it. Call after the app's write has committed; takes no `tx`. */
  syncItem(ref: EntityRef): Promise<SyncResult>;
  /** Built-in fallback: marks `ref` for the poller, in the app's transaction when `tx` is given. */
  enqueueSync(ref: EntityRef, opts?: { tx?: unknown }): Promise<void>;
  /**
   * Sends due reports, appeals and items until none is due, `limit` sends were started, or `maxMs` has passed;
   * then stops claiming and awaits in-flight sends (each ≤ the 20 s client timeout). For cron when
   * `delivery.intervalMs` is false: set `maxMs` to the function's timeout minus 25 s.
   */
  deliver(opts?: { limit?: number; maxMs?: number }): Promise<{ items: number; reports: number; appeals: number }>;
  /** Stops the poller: no new claims, awaits in-flight sends, leaves claims in place (they expire). */
  close(): Promise<void>;
  /** `pending` reflects only the fallback (`enqueueSync`); an app's own queue is invisible to tskit. */
  syncStatus(ref: EntityRef): Promise<{ pending: boolean; lastError: string | null; rejectedAt: string | null } | undefined>;
}
type SyncResult =
  | { status: 'sent' }
  | { status: 'gone' }                       // the loader returned nothing; nothing sent
  | { status: 'rejected'; error: string };   // Coop will never accept this payload (§3.2); also emits 'item.rejected'
// Anything else throws. Coop and network failures throw CoopRetryableError { status?: number; misconfigured: boolean }.

delivery?: {
  intervalMs?: number | false;   // poller, default 1000; false = no timers (web processes, serverless: cron calls ts.deliver())
  concurrency?: number;          // sends in flight per instance, default 4
  backoffMs?: number[];          // default [1s, 5s, 30s, 2m, 10m]; the last step repeats
  visibilityMs?: number;         // a claim holds a row this long, default 60_000; must be ≥ 2 × the 20 s client timeout
};
```

`syncItem` refuses to run with a transaction because it sends HTTP: inside an app transaction it would hold the transaction across the request, and could send a version that then rolls back. It runs the loader with `{ tx: undefined }`.

The poller's timers start when `ready()` first succeeds. Apps with several processes run it in worker processes and set `intervalMs: false` everywhere else (web processes, CLI commands).

**Coop's answers**, classified in one function (`classifyCoopResponse`) for items, reports and appeals:

| Answer | Outcome |
| --- | --- |
| 2xx | sent |
| 400 where **any** entry of the body's `errors[]` has a `title` starting "We could not find an Item Type" (Coop reads item types from an eventually consistent cache, so it follows `tskit sync`; `/report` and `/report/appeal` look up the reported, thread and additional items too, and can return it beside another error) | retryable |
| any other 400, 413, 422 | rejected: parked (items), `failed` (reports, appeals) |
| 401, 403 | retryable, `misconfigured: true`, emits `delivery.misconfigured` |
| anything else, network errors | retryable |

The body match is narrow and lives only there; upstream-issues R07 asks Coop for a distinct error code so it can go. Accepted: a field `tskit sync` has just added can fail Coop's schema validation during the same cache lag; that item is parked until its next edit and `doctor` shows it, and such a report is `failed` and can be filed again.

### 3.2 What `syncItem` does

1. `G = items.queued_gen` for the ref (0 if no row). Autocommit read.
2. `data = await load[entity](id, {})`. Nothing loaded: finish as in step 6 without sending, log, return `gone`.
3. `item = toCoopItem(…)`; `h = versionHash(entity, item.data)` over the Coop-shaped data (§8).
4. Upsert `items`: `sent_version = h`; `sent_seq = nextSeq()` only if `sent_version` changed; `updated_at = now`. Written before the send, because Coop's rules can call back before `/items/async` answers.
5. `POST /items/async`.
6. Record, for any caller, as an upsert (a throw before step 4 may find no row), setting `updated_at`:
   - sent: `done_gen = max(done_gen, G)`, `last_error = NULL`, `rejected_at = NULL`;
   - rejected: `done_gen = max(done_gen, G)`, `last_error`, `rejected_at`; return `rejected`;
   - any throw from steps 2–5 (loader, mapping, Coop, network): `last_error` with the status code, then rethrow.

`syncItem` never touches `claimed_until` or `attempts`; those belong to the poller (§3.3). `doctor` reads `last_error` and `rejected_at`, so failures are visible whichever mechanism called `syncItem`.

Two or three autocommit writes per sync, no transaction, no lock.

Hard deletes: a loader that returns nothing can't tell Coop the item is gone (Coop has no delete API either, R8). Apps that hard-delete should return a tombstone with the `isDeleted` role set, or soft-delete; this is documented.

### 3.3 Delivery state, claims and the fallback

Items, reports and appeals carry the same columns: `next_attempt_at` bigint NOT NULL, `claimed_until` bigint?, `attempts` int, `last_error`?. A row is pending when its table's predicate holds: `queued_gen > done_gen` for items, `status = 'pending'` for reports and appeals. Every insert sets `next_attempt_at = :now`.

The poller (and `deliver()`) claims one row whenever a send slot is free (up to `concurrency`), and sends it at once, so a claim covers one send. It picks from reports, then appeals, then items, so a backlog of items (a backfill, an outage) never delays a user's report. If the claim returns nothing (another instance took the row), it picks again, up to 3 times, before waiting for the next tick:

```sql
-- pick: the oldest due row with <pending> AND next_attempt_at <= :now AND (claimed_until IS NULL OR claimed_until <= :now)
UPDATE <t> SET claimed_until = :mine, attempts = attempts + 1        -- :mine = :now + :visibilityMs
WHERE <key> = :k AND <pending> AND next_attempt_at <= :now
  AND (claimed_until IS NULL OR claimed_until <= :now)
RETURNING <key>
```

Under READ COMMITTED a concurrent claimer re-evaluates the `WHERE` after the first commits and gets nothing; on SQLite the one connection serializes them. A row is held for one sender until it finishes or `visibilityMs` passes. The poller's own finish is conditional on its claim:

```sql
UPDATE <t> SET claimed_until = NULL, attempts = 0 /* or: next_attempt_at = :now + backoff(attempts) on a retryable failure */
WHERE <key> = :k AND claimed_until = :mine
```

A finisher whose claim expired and was taken over changes nothing. An idle tick is three indexed reads (partial indexes on `next_attempt_at` per table).

`enqueueSync` (in `{ tx }` when given):

```sql
INSERT INTO items (ref, queued_gen, next_attempt_at, updated_at) VALUES (:ref, 1, :now, :nowIso)
ON CONFLICT (ref) DO UPDATE SET queued_gen = items.queued_gen + 1, rejected_at = NULL, updated_at = :nowIso,
  next_attempt_at = CASE WHEN items.queued_gen > items.done_gen THEN items.next_attempt_at ELSE :now END,
  attempts        = CASE WHEN items.queued_gen > items.done_gen THEN items.attempts ELSE 0 END
```

It never touches `claimed_until`, so an edit during a send doesn't release the claim: the in-flight sync finishes with `done_gen = G < queued_gen`, its finish clears the claim, and the next tick syncs the item again. An item already pending keeps its backoff. A direct `syncItem` (an app job, a backfill) running beside a poller claim isn't excluded by it; that mix is allowed and can send concurrently (§3.4).

A crash mid-send leaves the claim to expire; the row is sent again: at least once, harmless for items. `close()` (on SIGTERM) stops claiming and awaits in-flight sends rather than clearing their claims, so a clean shutdown doesn't duplicate a report. Instance clock skew only shifts when a claim or backoff ends.

### 3.4 Guarantees

**Order.** A sync sends whatever is current when it loads. If two syncs of one item run at once, the one that loaded first can arrive last, and Coop keeps the older version until the next sync. Where that can happen:

| Mechanism | Concurrent syncs of one item |
| --- | --- |
| Fallback (`enqueueSync`) | no, unless a sync outlives `visibilityMs` |
| pg-boss, `stately` queue with `singletonKey: ref` | no: at most one active job per key; a waiting job is coalesced |
| BullMQ, `deduplication: { id: ref, keepLastIfActive: true }` | no: one active job per id, the latest data kept for after it (open-source BullMQ; groups are Pro-only) |
| graphile-worker, `jobKey: ref` | yes: a new job is created beside a running one. Serialize with a bounded set of named queues (`queueName: 'tskit-sync-' + hash(ref) % 16`), not one queue per ref |
| Redis queue without dedup, a bare `syncItem` after commit, mixing a queue with the fallback | yes |

A queue must never drop a new job because one for the ref is **running** (it may have loaded before the edit): `.dedup({ id })` in @adonisjs/queue and BullMQ simple-mode deduplication do exactly that, so don't use them for syncs.

Even serialized sends can be processed out of order inside Coop, since `/items/async` queues internally. Not done: re-loading after the send and re-sending on a changed hash (narrows only the in-process window, doubles loads).

**Saved ⇒ reaches Coop** holds when the enqueue commits with the app's write **and** the mechanism keeps retrying through an outage:

| Mechanism | Holds? |
| --- | --- |
| `ts.enqueueSync(ref, { tx })` | yes (retries forever) |
| pg-boss `send(…, { db: fromKysely(tx) })` | yes, while its retries last: set `retryLimit` high, `retryBackoff: true`, `retryDelayMax: 600` and a `deadLetter` (default `retryLimit` is 2 with no delay) |
| graphile-worker `add_job` in the app's transaction | yes, for its default 25 attempts |
| App's own outbox table, or CDC | yes, by the app's retry policy |
| Redis queue (BullMQ, @adonisjs/queue on Redis), enqueued after commit | no: a crash between commit and enqueue loses the sync until the next edit. Both default to one attempt: configure `attempts`/`maxRetries` with backoff |
| `await ts.syncItem(ref)` after commit, no queue; `enqueueSync` without `tx` after an autocommitted write | no, same window |

This is the trade-off the app already made for its other side effects (search indexing, emails); the docs state it rather than overrule it.

**Hook points and backfill.** The enqueue belongs where the app already reacts to writes: Lucid `@afterSave`/`@afterDelete` (using `model.$trx`), Prisma `$extends` query hooks, or by hand next to the write with Kysely and Drizzle. Model hooks miss bulk writes (Lucid skips them for `Model.query().update()`/`.delete()`); those enqueue by hand. Existing data, or items written before tskit was added, are backfilled with a loop over the app's ids calling `enqueueSync` (or sending the app's job).

## 4. Reports and appeals

Coop's `/report` and `/report/appeal` have no idempotency key (R7), and a report's status (`pending` → `submitted` → `resolved`) follows delivery. Their rows are their own delivery queue, with `payload` json (the snapshot built at report time, as in r5) and the delivery columns of §3.3:

- `ts.report()` / `ts.appeal()` insert the row, due now, in one transaction (the app's with `{ tx }`). The poller, or `ts.deliver()` from cron, sends it, typically within `intervalMs`.
- Record: `UPDATE … SET status = 'submitted', coop_report_id = … WHERE id = :id AND status = 'pending'`; `failed` when rejected (§3.1; a new report is then allowed; emits `delivery.rejected { kind, id, error }`, as `item.rejected` does for items); otherwise the poller's backoff.
- Duplicates in Coop happen only if a sender dies or times out after Coop accepted the request (R7, as in r5).
- Known Coop limitation: Coop can drop a concurrent report from the item's review job (R7); tskit still resolves that report on the moderator's decision for the item.

Rejected alternatives: sending inline from `ts.report()` (a second row state, a pre-claim and fire-and-forget sends that a serverless runtime freezes, to save about a second); sending inline with no retry (a Coop outage loses reports); routing them through the app's queue (a second job type for every app, for a rare one-shot action whose status lives in library rows anyway).

Apps on their own queue for items still run the poller (in a worker) for reports and appeals, or call `ts.deliver()` from cron.

## 5. Notifications

```ts
notify?: NotifyHook | false;   // default inboxNotify()
type NotifyHook = (n: Notice, ctx: { tx: unknown; joined: boolean; afterCommit(fn: () => unknown): void }) => Promise<void>;
interface Notice { user: EntityRef; kind: string; message: string; link: string | null; ref: string | null; cause: 'decision' | 'released' | 'report_resolved' | 'appeal_decided' | 'gate' | 'app' }
export function inboxNotify(): NotifyHook;   // writes tskit_notifications through ctx.tx; serves /me/notifications
ts.notify(user: EntityRef, n: Omit<Notice, 'user' | 'cause'>, opts?: { tx?: unknown }): Promise<void>;
```

- The library decides who is told what (`messages`, `links`, the "no second notice" rules); the app decides how it reaches them.
- `notify` runs inside the ledger write's transaction (the dispatch transaction on Postgres, a library transaction on SQLite), in a savepoint, under the 5 s single-connection bound. A write or enqueue through `ctx.tx` commits exactly when the decision does.
- If the hook throws, the savepoint rolls back, `notify.failed` is emitted and logged, and the ledger write still commits (in a joined call, if the app's transaction does): without R1's durable delivery Coop won't redeliver, so a failed notice must not lose the decision.
- `ctx.afterCommit(fn)` queues `fn` to run after the library's commit, for channels that can't join the transaction (a Redis queue, an email API): at most once, lost if the process dies first. Callbacks are queued per savepoint and per transaction attempt, and dropped when either rolls back, so a throwing hook's callbacks and those of a retried attempt never run.
- In a joined call (`ts.notify(…, { tx })`, `recordEnforcement(…, { tx })`, a gate notice in the caller's transaction) the library can't see the app's commit, so `ctx.joined` is true and `ctx.afterCommit` throws; a hook checks `ctx.joined` and falls back to `ctx.tx`. The error: "afterCommit is unavailable inside your transaction: use ctx.tx, or deliver after your own commit".
- A hook that does I/O directly runs before commit and holds the `ref:` lock meanwhile; if the dispatch then fails, a redelivery (only with R1's prototype, or a `tskit webhooks replay`) calls it again. The docs say to enqueue through `ctx.tx` or use `afterCommit`.
- `ts.notify()` and gate notices run in the caller's `tx` when given, else in a library transaction.
- `notification.created` is emitted only after tskit's own commit: a joined call's inbox row commits with the app's transaction, which tskit can't see, so it emits none (as `afterCommit` throws there). `notify.failed` is queued with the transaction's after-commit steps, so a rolled-back or retried attempt of tskit's own transaction doesn't emit it; in a joined call it is emitted when the call returns, also if the app then rolls back.
- `inboxNotify()` (the default) keeps today's table, `ts.inbox()`, the `/me/notifications` routes, `<ts-notifications>` and `me().unread`. With `notify: false` or a custom hook, those routes answer 404 and the element renders nothing. `ts.hasInbox` says which, for adapters and pages.

## 6. Ledger writes and webhooks across instances

Unchanged from r5 §4.1, §4.3 and §4.4:

| Transaction | Locks |
| --- | --- |
| ledger write (action, dismiss, appeal decision, `recordEnforcement`) | `ref:<refKey>` |
| webhook dispatch (Postgres) | `wh:<hash>`, then `ref:<refKey>` at its ledger step |
| migration | `migrate` |

- The ledger write re-runs the R3 guards, the `existing` lookup and the dismiss holds under `ref:`; a losing body's banked content is removed after commit.
- Postgres dispatch: one transaction per delivery, a slot under `webhooks.maxConcurrent`, a `pg_try_advisory_xact_lock` loop on `wh:` to `webhooks.waitMs`, effects and ledger write in a savepoint, raced against `webhooks.dispatchMs`. SQLite and memory: an in-process keyed mutex.
- Effects run outside the ledger transaction; the residual "loser's effect already ran" window stays documented (r5 §4.3).
- `notify` (§5) is the one app hook added inside the ledger transaction, in its own savepoint.

Lock order in app transactions. `syncItem` takes no lock. A joined transaction holds, until the app commits:

- `ref:` locks from `recordEnforcement`;
- the `items` row lock from each `enqueueSync` (an upsert).

Two app transactions that do either for the same refs in different orders can deadlock (40P01, the app's to retry). Enqueue in a stable order (sorted by ref), and last in the transaction, so the row is locked briefly. Meanwhile a poller claim, or `syncItem`'s writes for that item (§3.2 steps 4 and 6), wait for the app's commit.

## 7. Schema and migrations

### 7.1 Tables

All `qualify(name)`, primary key `id` (text) unless noted. Column types as r5 §3.1.

| Table | Columns (beyond `id`) | Indexes |
| --- | --- | --- |
| `items` (pk `ref`) | `sent_version`?, `sent_seq` bigint?, `queued_gen` bigint 0, `done_gen` bigint 0, `rejected_at` iso?, `updated_at` iso (set by every write), + delivery columns | (`next_attempt_at`) `WHERE queued_gen > done_gen` |
| `webhook_events` | as r5 | as r5 |
| `enforcements` | as r5 | as r5 |
| `reports` | r5's, plus `payload` json, + delivery columns | r5's, plus (`next_attempt_at`) `WHERE status = 'pending'` |
| `appeals` | r5's, plus `payload` json, `coop_appeal_id`?, + delivery columns | r5's, plus (`next_attempt_at`) `WHERE status = 'pending'` |
| `notifications` | as r5; written only by `inboxNotify()` | as r5 |
| `migrations` | `id`, `applied_at` | |

Delivery columns (§3.3): `next_attempt_at` bigint NOT NULL (default 0 on `items` rows the R3 upsert creates), `claimed_until` bigint?, `attempts` int 0, `last_error`?.

`items` rows aren't pruned: one small row per item the app has synced, like an id mapping. R3 needs `sent_*` for as long as decisions about the item can arrive.

`prune()` drops `webhook_events` older than `retention`; there are no outbox rows to prune.

### 7.2 Migrations

The r5 DSL and compiler (r5 §3.2) stay; `0001_init` is rewritten for the tables above (the packages are unreleased).

- **Primary:** `tskit migrations sql --dialect postgres|sqlite [--prefix] [--schema] [--since <id>] [--out <dir>]` writes one `.sql` file per migration, for Prisma, Drizzle, Knex, Lucid, Kysely's migrator or Flyway. Each file ends by inserting its id into `migrations`.
- **Runner:** `migrate(storage)` and `tskit migrate --db <url>`, for examples and quick starts.
- `ts.ready()` checks `missingMigrations()` once and fails fast with the command to run; the prototype-tables error stays.
- Coexistence with Prisma Migrate and Drizzle Kit: as r5 §3.4.

## 8. R3 without the outbox

R3 read the item's version history from the outbox in three places. With one `items` row per item:

| Use | Revision 5 | Revision 6 |
| --- | --- | --- |
| Ordering guard ("moderator decision stands"): a rule hit is refused while an active moderator decision is newer than the latest version Coop may have | `lastSent.seq` | `items.sent_seq`. Same behaviour |
| Replay refusal for a reversed rule decision: needs a newer version since the reversal | `lastSent.seq` | `items.sent_seq`. Same |
| Ignore version scope: is the Ignore about the latest version, and if not, which holds and reports predate the next version | full history, effect versions excluded | the Ignore's `data` hashed with `versionHash` and compared with `sent_version`. Equal: full dismiss. Different: stale, scope = before `sent_seq` |

`versionHash(entity, coopData)` is SHA-256 over r5's `comparable()` of every schema field except the `isDeleted` role and the entity's `unversioned` fields. Both inputs are Coop-shaped: the sent side is `toCoopItem(…).data` (refs as `{ id, typeId }` with prefixed Coop ids, media as signed URLs), the other is the Ignore body's `data`; `comparable()` only matches values in that shape. A resend of an unchanged version keeps `sent_seq` (§3.2 step 4), so duplicate jobs don't count as new versions.

`unversioned: ['suspended']` on an entity names fields an effect writes that aren't news to a moderator (a few lines: they join the `isDeleted` exclusion). It is a small new piece of R3 config surface, accepted as the price of removing the effect mark.

Degradations, documented in design.md R3 and not worked around:

- **Effect-made versions count as newer**, unless the changed fields are `unversioned`. The effect mark (AsyncLocalStorage) can't reach a sync that runs later in a job. An Ignore about the version before such a change is treated as stale: reports and holds from before that version are resolved, nothing after, no dismiss is recorded, and `webhook.refused` is emitted.
- **Stale scope is "before the latest version"**, not "before the version after the Ignore's". With two or more versions sent after the one the moderator saw, holds placed on the intermediate versions are lifted too. Gate holds stay on a stale Ignore, as r5 did when the Ignore's version was no longer stored.
- **A version Coop rejected (400/413/422) counts as sent**, since it is recorded before the send.
- **No row, or `sent_version` NULL** (an item synced before `items` existed; a row `enqueueSync` or a backfill created that hasn't been sent; a `gone` or failed first sync): the Ignore is treated as current, and the ordering guard reads the item as never submitted (`sent_seq` 0), as r5 did for an item with no sent rows.
- **A version is dated by its send, not its write.** r5 assigned `seq` in the app's transaction; now `sent_seq` and `sent_version` change only when a sync runs. Between an edit and its sync (a queue backlog, hours of retries during an outage) an Ignore about the old version matches `sent_version` and is a full dismiss: it also resolves reports and lifts holds placed against the edited content, which Coop hasn't seen yet.

design.md's R3 row lists these five and drops the two exceptions revision 6 removes (parked-after-retries rows, the effect mark leaking into timers). Removed from `r3/`: `sentRows`, `isVersion`'s history walk, `by_effect` and the effect mark (`runAsEffect`/`isEffect`). Added: `versionHash` and `unversioned` (~10 lines). R3 code (`wc -l packages/core/src/r3/*.ts`) goes from 223 lines in the parked implementation to 205. R3-only columns to drop later: `items.sent_version`, `items.sent_seq`, `enforcements.event_hashes`, `seq`, `reversed_seq`; `webhook_events.hash`.

## 9. Framework adapters

What a framework adapter implements, besides `getUser`:

| Part | Interface | Express (`@tskit/express`) | Other frameworks |
| --- | --- | --- | --- |
| Webhook | `ts.handleWebhook({ rawBody: Buffer, signature, deliveryId }) → { status, body }` | `express.raw` before any parser | the framework's raw body: Fastify `addContentTypeParser(…, { parseAs: 'buffer' })`, Adonis `request.raw()`, Next route handler `await req.arrayBuffer()` |
| JSON API | `ts.http.handle({ method, path, query, body, user, contentType }) → { status, body }` (route table moved from express into core) | one catch-all route | one catch-all route |
| UI bundle | `uiDir` (static files) | `express.static` | the framework's static serving |
| Suspension gate | `ts.isActive(user)` + an `except` path list | `requireActive` | a middleware of ~10 lines |
| Storage | `SqlExecutor` (r5 §2.2), or `kyselyStorage` | n/a | only `@tskit/kysely` ships now. Next: Knex (covers Knex, Objection and Lucid; Lucid's transaction exposes its Knex transaction as `trx.knexClient`), then Drizzle; Prisma deferred |

The transaction handle is needed only for `enqueueSync`, `report`, `appeal` and `recordEnforcement` called inside the app's transaction, and is whatever the storage adapter's `isTransaction` recognizes. An app on its own queue never passes a transaction to tskit for item syncs.

## 10. Integration by stack

Loaders, effects, `canReport` and `tskit.config.js` are the same in every stack. What differs:

**A. Express + Kysely on Postgres + pg-boss (`examples/express`).**

```ts
import { fromKysely } from 'pg-boss';
const ts = createTrustSafety({ config, storage: kyselyStorage(db), load, effects, canReport });
app.use(tskitRouter(ts, { getUser: (req) => req.user }));
await ts.ready();

await boss.createQueue('tskit-sync-dlq');
await boss.createQueue('tskit-sync', {
  policy: 'stately',                   // one waiting and one active job per singletonKey
  retryLimit: 100, retryBackoff: true, retryDelayMax: 600, deadLetter: 'tskit-sync-dlq',
});
await boss.work('tskit-sync', async ([job]) => { await ts.syncItem(ts.ref(job.data.entity, job.data.id)); });

// every write path:
await db.transaction().execute(async (tx) => {
  await tx.updateTable('posts').set(edit).where('id', '=', id).execute();
  await boss.send('tskit-sync', { entity: 'post', id }, { singletonKey: `post:${id}`, db: fromKysely(tx) });
});
```

Saved ⇒ reaches Coop: yes, for about 16 hours of retries; then the dead-letter queue. Concurrent syncs of one item: none. On a `stately` queue only one job per key can be in `retry`; a second job that fails meanwhile goes straight to `failed`, and to the dead-letter queue, which is harmless because the retrying job loads the current version; dead-letter entries are therefore partly noise, and `doctor` (`items.last_error`) is the place to look for items that keep failing. tskit's poller runs in the worker for reports and appeals.

**B. AdonisJS + Lucid + @adonisjs/queue, database driver (`examples/adonisjs`).**

```ts
// app/jobs/sync_to_coop.ts
import app from '@adonisjs/core/services/app';
import { exponentialBackoff, Job } from '@adonisjs/queue';
import { knex } from '@adonisjs/queue/drivers/knex_adapter';
import type { JobOptions } from '@adonisjs/queue/types';
export default class SyncToCoop extends Job<{ entity: string; id: string }> {
  static options: JobOptions = { name: 'SyncToCoop', maxRetries: 100, retry: { backoff: exponentialBackoff({ baseDelay: '1s', maxDelay: '10m' }) } };
  async execute() {
    const ts = await app.container.make('tskit');
    await ts.syncItem(ts.ref(this.payload.entity, this.payload.id));
  }
}
// the job is a row in the app's transaction: Lucid exposes its Knex transaction as trx.knexClient
export const syncToCoop = (trx, ref) => SyncToCoop.dispatch({ entity: ref.entity, id: ref.id }).with(knex(trx.knexClient));

// every write path:
await db.transaction(async (trx) => {
  await Post.query({ client: trx }).where('id', id).update(edit);
  await syncToCoop(trx, ts.ref('post', id));
});

// app/services/lucid_storage.ts: sqlStorage over Lucid (~30 lines): db.rawQuery / trx.rawQuery with
// `placeholders: 'question'` (Knex binds `?`), db.transaction(fn, { isolationLevel: 'read committed' })
// providers/trust_safety_provider.ts: a `tskit` container binding; start() runs ts.ready() and the
// queue worker, shutdown() stops both before Lucid closes its pool
// app/controllers/tskit_controller.ts: webhook from request.raw(), API catch-all, ui files (~45 lines)
```

Saved ⇒ reaches Coop: yes, as in A: `config/queue.ts` uses `drivers.database()` (Lucid's connection), and the dispatch through a Knex adapter built on the app's transaction commits or rolls back with the write; retries for about 16 hours. Concurrent syncs of one item: possible (no `.dedup()`: it skips a dispatch while a job for the item is active, and that job may have loaded the item before the write); the next sync corrects a stale send. tskit's poller runs in the worker for reports and appeals.

Chosen over Redis and a model hook: the database driver is one of `@adonisjs/queue`'s two configure choices and needs no Redis; with Redis the dispatch can only follow the commit (`$trx.after('commit')`), which loses a sync on a crash. Explicit `syncToCoop` calls rather than `@afterSave`: Lucid's hooks don't fire for query-builder updates (effects, edits), and would sync the post the upload gate inserts as `held` before HMA has looked at it.

**C. Express + Kysely on SQLite, no queue.**

```ts
const ts = createTrustSafety({ config, storage: kyselyStorage(db), load, effects, canReport });   // notify defaults to the inbox
app.use(tskitRouter(ts, { getUser }));
await ts.ready();

await db.transaction().execute(async (tx) => {
  await tx.insertInto('photos').values(row).execute();
  await ts.enqueueSync(ts.ref('photo', id), { tx });   // the poller sends it within ~1 s
});
```

Saved ⇒ reaches Coop: yes. Concurrent syncs of one item: none. Serverless: `delivery: { intervalMs: false }` and a cron calling `await ts.deliver()`.

**Backfill**, any stack: `for (const id of await allPostIds()) await ts.enqueueSync(ts.ref('post', id));` (or send the app's job).

| | Storage | Item delivery code | Transaction passed to tskit | HTTP | Notices |
| --- | --- | --- | --- | --- | --- |
| A | ships | two queues + worker + one `send` per write path | no | ships | inbox, or `notify` |
| B | `sqlStorage` over Lucid in the app (~30 lines) | job class + one dispatch per write path | no | ~45-line controller | inbox, or `notify` |
| C | ships | one `enqueueSync` per write path | yes | ships | inbox |

## 11. Removed since revision 5, and why

| Removed | Why it is no longer needed |
| --- | --- |
| `outbox` table (15 columns, 4 indexes), `Outbox` class, `ts.submit`, `ts.outbox.*`, `drain({ maxMs })`, `drainKey`, `kick` | Item delivery is `syncItem` from the app's mechanism, or the `items` fallback |
| `pos` identity and per-key ordering, `dueOutboxHeads` | Each sync sends the current version; order no longer carries meaning |
| Lease tokens, claim/record fences, release on `close()` and drain time limits | A claim is one conditional `UPDATE` on `claimed_until` that expires on its own; a late finisher can't undo newer work |
| The `outbox` lock and the `item:` lock, "loader runs under the item lock" | No ordered insert to protect; `syncItem` loads committed data outside any transaction |
| Joined `submit` must be READ COMMITTED | No loader runs inside the app's transaction any more |
| Queue mode: `schedule`, its savepoint wrapping, `sweepMs`, after-commit scheduling | The app enqueues its own job; the library never calls into its queue |
| `maxAttempts` parking of retryable failures | Retry forever at the last backoff; only 400/413/422 park |
| `outbox.by_effect`, the effect mark, `sentRows` | R3 degrades instead (§8) |
| Outbox-specific tests: claims, claim against record, lease expiry, clock-offset order, queue hook | The mechanisms are gone |
| Open question "queue mode keeps the library table" | Resolved by the owner: the app's queue, not the library table |

## 12. Parked implementation (`reitblatt/async-storage-outbox`, e78c0fd..228c6f5)

| Part | Fate |
| --- | --- |
| `storage.ts`, `sql-storage.ts`, `storage-memory.ts` | reuse; delete `dueOutboxHeads`, `pos`, lease fields, `item`/`outbox` lock kinds (~-60 lines) |
| `@tskit/kysely` (adapter, `nodeSqlite`, dialect detection, PGlite rejection) | reuse unchanged |
| `migrations.ts` (DSL, compiler, runner, prototype detection) | reuse; rewrite `0001_init`; drop `identity`; add `--out` to `migrations sql` |
| `outbox.ts` (282 lines), `outbox.test.ts` | remove; new `delivery.ts` (~120: one claim and backoff for items, reports and appeals; poller with `concurrency`) with its tests. Backoff is reused from `outbox.ts`; status classification is rewritten (§3.1): `coop.ts` treats only 429 and 5xx as retryable, which would park on 401 |
| `r3/guard.ts`, `r3/seq.ts`, `r3/versions.ts` | reuse `serialize`, `checkAction`, `bankedByFailedAttempt`, seq helpers, `comparable`; rewrite `ignoreScope` on `items`; add `versionHash`; delete `sentRows`, effect mark |
| `trust-safety.ts` | reuse `#tx`, `ts.in`, `ready()`, hook plumbing, ledger and webhook paths; replace `submit` with `syncItem`/`enqueueSync`; report/appeal enqueue → rows due now; `#notify` → hook in a savepoint, its `after` array → `ctx.afterCommit`; inbox as `inboxNotify()`; move routes into `ts.http` |
| `@tskit/express`, `@tskit/media` | reuse; express shrinks to mounting over `ts.http` |
| CLI (`migrate`, `migrations sql`, `--db`) | reuse; `doctor --db` reads `items.last_error`/`rejected_at` and failed or backing-off reports and appeals instead of parked outbox rows; its media-URL check needs `--media-url` (no item data is stored) |
| Adapter suite, `tx.test.ts` | reuse minus outbox and queue-hook cases |
| `multi-instance.test.ts` | keep copies-of-one-body, different-bodies, reports/appeals; drop claim, lease and order cases; add §13's |
| Examples (forum on Postgres, photos on SQLite) | reuse. Forum: `ts.in(tx).submit(ref)` → a pg-boss `send` in the transaction (stack A; pg-boss is an example-only dependency, approved). Photos: → `ts.enqueueSync(ref, { tx })` (stack C). Effects that resubmit use the same path; both keep the default inbox |

## 13. Tests that change

- `classifyCoopResponse`, one case per row of §3.1's table: a 400 with the item-type-not-found body is retryable and leaves the item pending, also when a report's body carries it beside another error; another 400 rejects; 401 throws `CoopRetryableError { misconfigured: true }`, leaves the item pending and emits `delivery.misconfigured`.
- `syncItem`: sends the current data; `gone` on a missing item; `rejected` with `item.rejected`; a 2xx after a rejection clears `rejected_at`; `sent_seq` unchanged on a resend of the same version; a throw records `last_error` when called directly (no poller) and leaves `claimed_until` and `attempts` alone.
- Version hash: an entity with a `ref:` field and a `mediaUrl`-mapped media field; the Ignore body for the sent version matches, an edited one doesn't; an `unversioned` field change matches.
- Claims (one test per table): `enqueueSync` in a rolled-back transaction leaves nothing pending; an enqueue during a send causes no second in-flight sync, and the item is sent again after the first finishes; two instances polling one due row send it once (Postgres, barrier between read and claim); an expired claim is sent again; a late finisher whose claim was taken over doesn't clear the new claim; a direct `syncItem` during a poller claim doesn't clear it; a loader throw records `last_error` and backs off; backoff repeats its last step; with a slow Coop and more due rows than `concurrency`, each report is sent once (claims per free slot); with 1,000 due items and one report, the report is sent within one tick; a lost claim picks again; `deliver({ maxMs })` stops claiming at `maxMs` and awaits in-flight sends, and stops waiting for a slot the poller holds at `maxMs`; `deliver()` beside the poller and another `deliver()` keeps to `concurrency`; a queued ref whose entity is no longer configured is finished as rejected; `close()` awaits in-flight sends and leaves claims; `enqueueSync` on a done row resets `attempts`; every upsert sets `updated_at` (NOT NULL).
- Single connection: calls without `tx` inside an app transaction wait out `waitMs` and name `{ tx }`; a library transaction's handle, and each hook call's handle, is refused once it ended (SQLite).
- CLI: `tskit migrate` creates a missing SQLite file; a `--db` URL that isn't postgres is refused without creating a file.
- Reports and appeals: sent by the next poll whether library-owned or joined; a crash after insert leaves them due, and they are sent; 400 → `failed` and a new report allowed.
- R3: the five degradations in §8, each pinned by a test; degradation 4 covers a backfilled row never sent and a row left by a `gone` sync.
- `notify`: a write through `ctx.tx` rolls back with a failed dispatch; a throwing hook leaves the ledger committed and emits `notify.failed`; `afterCommit` runs after commit only, never for a throwing hook or a rolled-back attempt, and throws in a joined call, where `ctx.joined` is true; `notify: false` makes `/me/notifications` 404; `ts.notify(…, { tx })` joins `tx`; joined inbox writes emit no `notification.created`; `notify.failed` is emitted once, not for a rolled-back attempt; a hook that timed out can't write through `ctx.tx`; notices carry their `cause`.
- `ts.http.handle`: routes by method and path, maps library refusals to their status and code, and answers 404 on the notification routes unless notices go to the inbox.
- E2E: the shared suite (`examples/shared/e2e`, 23 tests) against `examples/express` on Postgres with pg-boss, including the two-process scenario.

Dependencies: unchanged from r5 §9 (kysely, pg, @types/pg), plus pg-boss 12.41.0 (MIT; its new transitive packages are MIT, `type-fest` MIT or CC0-1.0, `temporal-spec` and `@opentelemetry/api` Apache-2.0) in `examples/express` only. No library package depends on a queue. With pg-boss in the workspace, the lockfile also resolves vitest's optional `@opentelemetry/api` peer (the same 1.10.0); the library's own dependencies are unchanged.

## 14. Open questions

None. Resolved since: **pg-boss in the Express example** was approved as an example-only dependency; `examples/express` runs stack A end to end, its first process running the sync worker and tskit's poller (`RUN_WORKER=0` makes a web-only process, as the E2E's second instance is).

Settled in review round 1 of this revision: only `@tskit/kysely` ships now (Knex, then Drizzle); effect-made versions degrade, narrowed by `unversioned`; `notify` defaults to `inboxNotify()`; the re-check after send stays declined unless Coop documents per-item processing order for `/items/async`.
