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
| The library's outbox, its `schedule` hook and queue mode are removed | Superseded by the two calls above (§11) |
| Residual race: two syncs of one item can send out of load order. Not closed; documented. Apps that need it serialize per item in their queue | Closing it needs Coop version numbers. A send that loads last but arrives first is corrected by the next sync (§3.4) |
| Reports and appeals carry their own delivery state on their rows. Sent right after a library-owned commit, retried by the same poller with a conditional-update claim | They are one-shot user actions whose status the UI shows; a second job type in the app's queue would add wiring and no benefit (§4) |
| Retryable failures retry forever at the last backoff step (10 min); only a 4xx parks. No `maxAttempts` | A Coop outage shouldn't drop items or reports; parking after N attempts lost them and fed an R3 special case |
| Notifications are a `notify` hook called inside the ledger transaction with `{ tx }`. The inbox table and `<ts-notifications>` stay as one optional implementation, `inboxNotify()` | Apps have their own email, push or in-app channels; small apps still get a drop-in inbox, and it no longer shapes the core (§5) |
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

Kept as specified in r5: `Storage`, `StorageTx` (`lock`, `savepoint`, `handle`), `SqlExecutor`, `sqlStorage`, `kyselyStorage` and its dialect detection, `nodeSqlite`, `memoryStorage`, the transaction model (r5 §2.5) minus `submit`, the single-connection rules (5 s bound on connection waits and on hooks inside a transaction), the Postgres pool note (`webhooks.maxConcurrent + 2` connections beyond the app's peak), readiness.

Joined isolation: `enqueueSync` accepts any level (it is one upsert; under REPEATABLE READ or SERIALIZABLE a concurrent enqueue of the same ref can raise 40001, which the app retries like its own write). `report`, `appeal` and `recordEnforcement` accept READ COMMITTED or SERIALIZABLE, as in r5. Read-only methods accept any level.

## 3. Item sync

### 3.1 Interface

```ts
interface TrustSafety {
  /** Loads `ref` now and sends it. Call after the app's write has committed; takes no `tx`. */
  syncItem(ref: EntityRef): Promise<SyncResult>;
  /** Built-in fallback: marks `ref` for the poller, in the app's transaction when `tx` is given. */
  enqueueSync(ref: EntityRef, opts?: { tx?: unknown; delayMs?: number }): Promise<void>;
  /** One sweep of due items, reports and appeals; for cron when `delivery.intervalMs` is false. */
  deliver(opts?: { limit?: number }): Promise<{ items: number; reports: number; appeals: number }>;
  syncStatus(ref: EntityRef): Promise<ItemRow | undefined>;
}
type SyncResult =
  | { status: 'sent' }
  | { status: 'gone' }                       // the loader returned nothing; nothing sent
  | { status: 'rejected'; error: string };   // Coop answered 4xx; also emits 'item.rejected'
// Retryable failures (network, 429, 5xx) throw CoopUnavailableError (retryable: true): the app's queue retries.

delivery?: {
  intervalMs?: number | false;   // poller, default 1000; false = no timers (serverless: cron calls ts.deliver())
  batch?: number;                // default 20
  backoffMs?: number[];          // default [1s, 5s, 30s, 2m, 10m]; the last step repeats
  visibilityMs?: number;         // claim hides a row this long, default 60_000; must be ≥ 2 × the 20 s client timeout
};
```

`syncItem` refuses to run with a transaction because it sends HTTP: inside an app transaction it would hold the transaction across the request, and could send a version that then rolls back. It runs the loader with `{ tx: undefined }`.

### 3.2 What `syncItem` does

1. `G = items.queued_gen` for the ref (0 if no row). Autocommit read.
2. `data = await load[entity](id, {})`. Nothing loaded: set `done_gen = max(done_gen, G)`, log, return `gone`.
3. `item = toCoopItem(…)`; `h = versionHash(entity, data)` (§8).
4. Upsert `items`: `sent_version = h`; `sent_seq = nextSeq()` only if `sent_version` changed. Written before the send, because Coop's rules can call back before `/items/async` answers.
5. `POST /items/async`.
6. On 2xx: `done_gen = max(done_gen, G)`, `attempts = 0`, `last_error = null`. On 4xx: the same with `last_error` and `rejected_at` set, return `rejected`. On a retryable failure: throw.

Two autocommit writes per sync, no transaction, no lock.

Hard deletes: a loader that returns nothing can't tell Coop the item is gone (Coop has no delete API either, R8). Apps that hard-delete should return a tombstone with the `isDeleted` role set, or soft-delete; this is documented.

### 3.3 Built-in fallback: `enqueueSync` and the poller

`enqueueSync` (in `{ tx }` when given):

```sql
-- :due = now + delayMs. SQLite spells LEAST as the two-argument MIN().
INSERT INTO items (ref, queued_gen, due_at) VALUES (:ref, 1, :due)
ON CONFLICT (ref) DO UPDATE SET queued_gen = items.queued_gen + 1,
  due_at = LEAST(COALESCE(items.due_at, :due), :due), rejected_at = NULL
```

A row is pending while `queued_gen > done_gen`. The poller (and `deliver()`), per due row:

1. `SELECT ref, due_at FROM items WHERE queued_gen > done_gen AND due_at <= :now ORDER BY due_at LIMIT :batch` (autocommit; partial index). Nothing due: stop. An idle poll is one indexed read.
2. Claim: `UPDATE items SET due_at = :now + :visibilityMs WHERE ref = :ref AND due_at = :read AND queued_gen > done_gen RETURNING ref`. Only returned refs are synced. Under READ COMMITTED a concurrent claimer re-evaluates the `WHERE` after the first commits and gets nothing.
3. `syncItem(ref)`. If it throws retryable: `UPDATE items SET attempts = attempts + 1, due_at = :now + backoff(attempts), last_error = :e WHERE ref = :ref`.

An edit during the send bumps `queued_gen` past `G`, so step 6 of §3.2 leaves the row pending and it is synced again. A crash mid-send leaves the claim to expire after `visibilityMs`, and the row is synced again: at least once, harmless. There is no claim token: a late writer can only move `done_gen` forward to the generation it loaded, or push `due_at`. Instance clock skew only shifts when a row becomes visible.

What revision 5 needed and this doesn't: `pos` ordering (each sync sends the current version), leases with fences (a duplicate send is idempotent), release on `close()` and drain time limits (a claim just expires), the claim lock, and the `schedule` hook.

### 3.4 Guarantees

**Order.** A sync sends whatever is current when it loads. The residual race: J1 loads v1, J2 loads v2 and sends it, J1's v1 arrives last, and Coop keeps v1 until the item's next sync. Coop's `/items/async` queues internally, so even sends in order aren't promised to be processed in order. Mitigations, none of them complete:

- coalescing queued jobs per ref (pg-boss `stately` with `singletonKey`, graphile-worker `jobKey`). A queue must not drop a new job because one for the ref is **running**, since the running one may have loaded before the edit;
- the fallback's claim makes concurrent syncs of one ref rare: only a sync that outlives `visibilityMs`;
- apps that need a guarantee run syncs serially per item in their queue (graphile-worker `queueName: ref`, a BullMQ group).

Not done: re-loading after the send and re-sending on a changed hash. It narrows the in-process window but can't fix Coop-side reordering, and doubles loads.

**Saved ⇒ reaches Coop** holds exactly when the enqueue commits with the app's write:

| Mechanism | Holds? |
| --- | --- |
| `ts.enqueueSync(ref, { tx })` | yes |
| pg-boss `send(…, { db })` or graphile-worker `add_job` on the app's transaction | yes |
| App's own outbox table, or CDC | yes |
| BullMQ or any Redis queue, enqueued after commit | no: a crash between commit and enqueue loses the sync until the next edit |
| `await ts.syncItem(ref)` after commit, no queue | no, same window |

This is the trade-off the app already made for its other side effects (search indexing, emails); the docs state it rather than overrule it.

## 4. Reports and appeals

Coop's `/report` and `/report/appeal` have no idempotency key (R7), and a report's status (`pending` → `submitted` → `resolved`) follows delivery. Their rows are their own delivery queue:

- `reports` and `appeals` gain `payload` json (the snapshot built at report time, as in r5), `attempts`, `next_attempt_at`, `last_error`.
- `ts.report()` / `ts.appeal()` insert the row in one transaction (the app's with `{ tx }`). After a library-owned commit they start the send without awaiting it; the HTTP response doesn't wait for Coop. A joined row is sent by the next poll or `ts.deliver()`.
- Claim, send and record, per due row:
  1. `UPDATE reports SET attempts = attempts + 1, next_attempt_at = :now + :visibilityMs WHERE id = :id AND status = 'pending' AND next_attempt_at <= :now AND attempts = :read RETURNING id`.
  2. Send.
  3. `UPDATE … SET status = 'submitted', coop_report_id = … WHERE id = :id AND status = 'pending'` (`failed` on 4xx; on a retryable error, `next_attempt_at = :now + backoff(attempts)`).
- Duplicates in Coop happen only if a sender dies or times out after Coop accepted the request (R7, as in r5). `visibilityMs` ≥ 2× the client timeout keeps a live send from being claimed twice.

Rejected alternatives: sending inline in `ts.report()` with no retry (a Coop outage loses reports); routing them through the app's queue (a second job type for every app, for a rare one-shot action whose status lives in library rows anyway).

The poller covers `items`, `reports` and `appeals` in one tick. Apps on their own queue still run it for reports and appeals, or call `ts.deliver()` from cron.

## 5. Notifications

```ts
notify?: (n: Notice, ctx: { tx: unknown }) => Promise<void>;
interface Notice { user: EntityRef; kind: string; message: string; link: string | null; ref: string | null; cause: 'decision' | 'released' | 'report_resolved' | 'appeal_decided' | 'gate' | 'app' }
export function inboxNotify(): NotifyHook;   // writes tskit_notifications through ctx.tx; enables /me/notifications
```

- The library still decides who is told what (`messages`, `links`, the "no second notice" rules); the app decides how it reaches them.
- `notify` runs inside the ledger write's transaction (the dispatch transaction on Postgres, a library transaction on SQLite), under the 5 s single-connection bound. Writing a row or enqueueing through `ctx.tx` makes it exactly once with the decision. A hook that sends email directly is at least once (a rolled-back dispatch is retried by Coop) and holds the `ref:` lock for its I/O; the docs say to enqueue, not send.
- `ts.notify(user, n)` (app-originated notices) calls the same hook.
- Without `notify`, notices are dropped with a startup warning listing the configured messages.
- `inboxNotify()` keeps today's table, `ts.inbox()`, the `/me/notifications` routes, `<ts-notifications>` and `me().unread`. Without it, those routes answer 404 and the element renders nothing. Kept because both example apps and any app with no notification system want a drop-in list, and the code exists; optional because it is one implementation of the hook, not a core path.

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
- `notify` (§5) is the one app hook added inside the ledger transaction.

`syncItem` takes no lock, so the r5 lock-order rule for joined transactions shrinks to `ref:` only: two app transactions calling `recordEnforcement` for the same refs in different orders can deadlock (40P01, the app's to retry).

## 7. Schema and migrations

### 7.1 Tables

All `qualify(name)`, primary key `id` (text) unless noted. Column types as r5 §3.1.

| Table | Columns (beyond `id`) | Indexes |
| --- | --- | --- |
| `items` (pk `ref`) | `sent_version`?, `sent_seq` bigint?, `queued_gen` bigint 0, `done_gen` bigint 0, `due_at` bigint?, `attempts` int 0, `last_error`?, `rejected_at` iso?, `updated_at` iso | (`due_at`) `WHERE queued_gen > done_gen` |
| `webhook_events` | as r5 | as r5 |
| `enforcements` | as r5 | as r5 |
| `reports` | r5's, plus `payload` json, `attempts` int, `next_attempt_at` bigint, `last_error`? | r5's, plus (`status`, `next_attempt_at`) |
| `appeals` | r5's, plus `payload` json, `attempts` int, `next_attempt_at` bigint, `last_error`?, `coop_appeal_id`? | r5's, plus (`status`, `next_attempt_at`) |
| `notifications` | as r5; written only by `inboxNotify()` | as r5 |
| `migrations` | `id`, `applied_at` | |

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

`versionHash(entity, data)` is SHA-256 over r5's `comparable()` of every schema field except the `isDeleted` role, so both sides normalize the same way. A resend of an unchanged version keeps `sent_seq` (§3.2 step 4), so duplicate jobs don't count as new versions.

Degradations, documented in design.md R3 and not worked around:

- **Effect-made versions count as newer.** The effect mark (AsyncLocalStorage) can't reach a sync that runs later in a job. An Ignore about the version before an effect's change (e.g. the forum's `suspended` flag) is treated as stale: reports and holds from before that version are resolved, nothing after, no dismiss is recorded, and `webhook.refused` is emitted.
- **Stale scope is "before the latest version"**, not "before the version after the Ignore's". With two or more versions sent after the one the moderator saw, holds placed on the intermediate versions are lifted too. Gate holds stay on a stale Ignore, as r5 did when the Ignore's version was no longer stored.
- **A version Coop rejected (4xx) counts as sent**, since it is recorded before the send. r5 had a similar exception for rows parked after retryable failures.
- **No row** (an item synced before `items` existed): the Ignore is treated as current.

Removed from `r3/`: `sentRows`, `isVersion`'s history walk, `by_effect` and the effect mark (`runAsEffect`/`isEffect`). Added: `versionHash` (~8 lines). R3 code goes from ~195 to ~175 lines. R3-only columns to drop later: `items.sent_version`, `items.sent_seq`, `enforcements.event_hashes`, `seq`, `reversed_seq`; `webhook_events.hash`.

## 9. Framework adapters

What a framework adapter implements, besides `getUser`:

| Part | Interface | Express (`@tskit/express`) | Other frameworks |
| --- | --- | --- | --- |
| Webhook | `ts.handleWebhook({ rawBody: Buffer, signature, deliveryId }) → { status, body }` | `express.raw` before any parser | the framework's raw body: Fastify `addContentTypeParser(…, { parseAs: 'buffer' })`, Adonis `request.raw()`, Next route handler `await req.arrayBuffer()` |
| JSON API | `ts.http.handle({ method, path, query, body, user }) → { status, body }` (route table moved from express into core) | one catch-all route | one catch-all route |
| UI bundle | `uiDir` (static files) | `express.static` | the framework's static serving |
| Suspension gate | `ts.isActive(user)` + an `except` path list | `requireActive` | a middleware of ~10 lines |
| Storage | `SqlExecutor` (r5 §2.2), or `kyselyStorage` | n/a | `@tskit/kysely` ships; Knex/Lucid, Prisma and Drizzle executors are ~40-line sketches until a user needs one |

The transaction handle is needed only for `enqueueSync`, `report`, `appeal` and `recordEnforcement` called inside the app's transaction, and is whatever the storage adapter's `isTransaction` recognizes. An app on its own queue never passes a transaction to tskit for item syncs.

## 10. Integration by stack

Loaders, effects, `canReport` and `tskit.config.js` are the same in every stack. What differs:

**A. Express + Kysely on Postgres + pg-boss.**

```ts
const ts = createTrustSafety({ config, storage: kyselyStorage(db), load, effects, canReport, notify });
app.use(tskitRouter(ts, { getUser: (req) => req.user }));
await ts.ready();

await boss.createQueue('tskit-sync', { policy: 'stately' });          // coalesces waiting jobs, never a running one
await boss.work('tskit-sync', async ([job]) => { await ts.syncItem(ts.ref(job.data.entity, job.data.id)); });
const onTx = (tx) => ({ executeSql: (text, values) => tx.executeQuery(CompiledQuery.raw(text, values)) });

// every write path:
await db.transaction().execute(async (tx) => {
  await tx.updateTable('posts').set(edit).where('id', '=', id).execute();
  await boss.send('tskit-sync', { entity: 'post', id }, { singletonKey: `post:${id}`, db: onTx(tx) });
});
```

Saved ⇒ reaches Coop: yes. Retries, dead letters and monitoring: pg-boss's. tskit's poller runs only for reports and appeals.

**B. AdonisJS + Lucid + a Redis (BullMQ-based) queue.**

```ts
// start/tskit.ts
export const ts = createTrustSafety({ config, storage: lucidStorage(db), load, effects, canReport, notify });
// app/jobs/sync_to_coop.ts
export default class SyncToCoop extends Job { async handle({ entity, id }) { await ts.syncItem(ts.ref(entity, id)); } }
// start/routes.ts: webhook (raw body) + API catch-all, ~40 lines of adapter (§9)
router.any('/tskit/*', tskitAdonis(ts, { getUser: (ctx) => ctx.auth.user }));

// every write path:
await post.merge(edit).save();
await queue.dispatch(SyncToCoop, { entity: 'post', id: post.id });   // after commit, like the app's other jobs
```

Saved ⇒ reaches Coop: no, same as the app's other Redis jobs. To get it, call `await ts.enqueueSync(ref, { tx: trx })` inside `db.transaction(async (trx) => …)` instead, and let tskit's poller deliver. Needs a Lucid executor (`lucidStorage`, ~40 lines over Knex, unwritten) and an Adonis adapter (unwritten).

**C. Express + Kysely on SQLite, no queue (the photos example).**

```ts
const ts = createTrustSafety({ config, storage: kyselyStorage(db), load, effects, canReport, notify: inboxNotify() });
app.use(tskitRouter(ts, { getUser }));
await ts.ready();

await db.transaction().execute(async (tx) => {
  await tx.insertInto('photos').values(row).execute();
  await ts.enqueueSync(ts.ref('photo', id), { tx });   // the poller sends it within ~1 s
});
```

Saved ⇒ reaches Coop: yes. Serverless: `delivery: { intervalMs: false }` and a cron calling `await ts.deliver()`.

| | Storage | Item delivery code | Transaction passed to tskit | HTTP | Notices |
| --- | --- | --- | --- | --- | --- |
| A | ships | queue + worker (3 lines) + one `send` per write path | no | ships | app's (`notify`) |
| B | ~40-line executor | job class + one `dispatch` per write path | no (or yes, with the fallback) | ~40-line adapter | app's |
| C | ships | one `enqueueSync` per write path | yes | ships | `inboxNotify()` |

## 11. Removed since revision 5, and why

| Removed | Why it is no longer needed |
| --- | --- |
| `outbox` table (15 columns, 4 indexes), `Outbox` class, `ts.submit`, `ts.outbox.*`, `drain({ maxMs })`, `drainKey`, `kick` | Item delivery is `syncItem` from the app's mechanism, or the `items` fallback |
| `pos` identity and per-key ordering, `dueOutboxHeads` | Each sync sends the current version; order no longer carries meaning |
| Leases, `claim_token`, claim/record fences, release on `close()` and drain time limits | A duplicate sync is idempotent; claims are a visibility timeout that expires on its own |
| The `outbox` lock and the `item:` lock, "loader runs under the item lock" | No ordered insert to protect; `syncItem` loads committed data outside any transaction |
| Joined `submit` must be READ COMMITTED | No loader runs inside the app's transaction any more |
| Queue mode: `schedule`, its savepoint wrapping, `sweepMs`, after-commit scheduling | The app enqueues its own job; the library never calls into its queue |
| `maxAttempts` parking of retryable failures | Retry forever at the last backoff; only 4xx parks |
| `outbox.by_effect`, the effect mark, `sentRows` | R3 degrades instead (§8) |
| Outbox-specific tests: claims, claim against record, lease expiry, clock-offset order, queue hook | The mechanisms are gone |
| Open question "queue mode keeps the library table" | Resolved by the owner: the app's queue, not the library table |

## 12. Parked implementation (`reitblatt/async-storage-outbox`, e78c0fd..228c6f5)

| Part | Fate |
| --- | --- |
| `storage.ts`, `sql-storage.ts`, `storage-memory.ts` | reuse; delete `dueOutboxHeads`, `pos`, lease fields, `item`/`outbox` lock kinds (~-60 lines) |
| `@tskit/kysely` (adapter, `nodeSqlite`, dialect detection, PGlite rejection) | reuse unchanged |
| `migrations.ts` (DSL, compiler, runner, prototype detection) | reuse; rewrite `0001_init`; drop `identity`; add `--out` to `migrations sql` |
| `outbox.ts` (282 lines), `outbox.test.ts` | remove; new `delivery.ts` (~120: items poller, report/appeal sender, shared backoff) with its tests |
| `r3/guard.ts`, `r3/seq.ts`, `r3/versions.ts` | reuse `serialize`, `checkAction`, `bankedByFailedAttempt`, seq helpers, `comparable`; rewrite `ignoreScope` on `items`; add `versionHash`; delete `sentRows`, effect mark |
| `trust-safety.ts` | reuse `#tx`, `ts.in`, `ready()`, hook plumbing, ledger and webhook paths; replace `submit` with `syncItem`/`enqueueSync`; report/appeal enqueue → row delivery state; `#notify` → hook; inbox behind `inboxNotify()`; move routes into `ts.http` |
| `@tskit/express`, `@tskit/media` | reuse; express shrinks to mounting over `ts.http` |
| CLI (`migrate`, `migrations sql`, `--db`) | reuse; `doctor` reads `items.last_error`/`rejected_at` and failed reports instead of parked outbox rows, and its media-URL check reads a recent item's sent data via the loader |
| Adapter suite, `tx.test.ts` | reuse minus outbox and queue-hook cases |
| `multi-instance.test.ts` | keep copies-of-one-body, different-bodies, reports/appeals; drop claim, lease and order cases; add §13's |
| Examples (forum on Postgres, photos on SQLite) | reuse; `ts.in(tx).submit(ref)` → `ts.enqueueSync(ref, { tx })`; effects that resubmit use `enqueueSync`; both use `inboxNotify()` |

## 13. Tests that change

- `syncItem`: sends the current data; `gone` on a missing item; `rejected` on 4xx with `item.rejected`; throws retryable on 5xx/network; `sent_seq` unchanged on a resend of the same version.
- Fallback: `enqueueSync` in a rolled-back transaction leaves nothing pending; an edit during a send leaves the row pending and it is sent again; two instances polling one due row sync it once (Postgres, barrier between read and claim); a crashed sender's claim expires and the row is sent again; backoff repeats its last step.
- Reports and appeals: sent after a library-owned commit; a joined one by the next poll; claimed once across two instances; 4xx → `failed` and a new report allowed.
- R3: the four degradations in §8, each as a test that pins the documented behaviour.
- `notify`: called in the ledger transaction (a write through `ctx.tx` rolls back with a failed dispatch); `inboxNotify()` serves `/me/notifications`; without it, the route is 404.
- E2E: forum on Postgres (12/12, with the two-process scenario) and photos on SQLite (11/11), with and without the R1 Coop prototype.

Dependencies are unchanged from r5 §9 (kysely, pg, @types/pg). The stack examples' queues are not dependencies of the library or the example apps.

## 14. Open questions

1. **A queue-backed example.** Should one example app (forum) use pg-boss or graphile-worker instead of the fallback, so path A is tested end to end? It adds a dependency that needs approval.
2. **Which second storage adapter, if any, ships before release:** Knex/Lucid, Prisma or Drizzle.
3. **Effect-made versions in Ignore scope (§8).** Accept the degradation, or let `enqueueSync(ref, { byEffect: true })` and job payloads carry a flag the app passes back to `syncItem`? The latter is small but is R3 surface in the app's code; the recommendation is to accept.
4. **`notify` without a hook.** Drop notices with a warning (proposed), or default to `inboxNotify()` so the zero-config path still informs users?
5. **Re-check after send (§3.4).** Declined as not closing Coop-side reordering; revisit if Coop documents per-item processing order for `/items/async`.
