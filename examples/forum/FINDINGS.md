# Findings: Forum (App A) integrated directly with Coop

Source material: `INTEGRATION_LOG.md` (written as I went). This file is the summary.

## 1. What I built

A community forum (Express 5, server-rendered HTML, `node:sqlite`; one runtime
dependency) where users post, comment and report posts, comments and users.
All trust & safety runs through Coop:

```
 forum (localhost:4100)                                     Coop (API :8080, UI :3000)
 ───────────────────────                                    ───────────────────────────
 signup / post / comment / edit / delete ──outbox──▶ POST /items/async ──▶ rules engine ─┐
 "Report" form ───────────────────────────outbox──▶ POST /report ──▶ review queue        │
 "Appeal" form ───────────────────────────outbox──▶ POST /report/appeal ──▶ appeals q.   │
                                                                                         │
 /webhooks/coop/action/remove-content ◀── signed POST ── moderator decision / rule ◀─────┘
 /webhooks/coop/action/suspend-user   ◀──     "        (Review Console)
 /webhooks/coop/action/warn-user      ◀──     "
 /webhooks/coop/ignore                ◀──     "        "Ignore" decision
 /webhooks/coop/appeal                ◀──     "        Accept / Reject appeal
        │
        └─▶ moderation.js: hide/restore content, suspend/unsuspend, warn,
            resolve reports, notify reporter + author (in-app)
```

Working end to end (all covered by E2E tests against real Coop):

- report post / comment / user, with context (comment thread, parent post,
  user's recent content) → Coop job;
- moderator decisions in Coop's review console → remove content, suspend user
  (directly, or as an action on the author while reviewing their post), warn
  the author, ignore → app effects;
- reporter notified of the outcome ("action taken" / "no violation") and sees
  report status; author notified with an appeal link;
- appeals (content removal, suspension) → Coop appeals queue → accept
  (content restored / account reinstated) or reject (upheld) → notification;
- proactive: every create/edit/delete is submitted to Coop; a Coop rule
  auto-removes scam posts with no human involved;
- signed webhook verification, duplicate/replay suppression, durable
  outbound delivery.

## 2. How to run

See `README.md`. Short version:

```bash
pnpm install --ignore-workspace
# once: create-org-and-user.js in ~/coop/server, fill .env from .env.example
pnpm setup:coop                 # idempotent Coop provisioning -> .data/coop.json
pnpm start                      # http://localhost:4100
./scripts/install-browser.sh && pnpm test:e2e
```

Coop org used: **Forum Example**, admin `forum-admin@example.com`.

## 3. Integration surface (what a library would replace)

LOC are file line counts; for mixed files, the T&S share is my estimate.

| Module | LOC | Responsibility | Library equivalent |
| --- | ---: | --- | --- |
| `scripts/coop-admin.js` | 51 | Log into Coop GraphQL with the admin password, carry the session cookie | config-sync CLI auth (needs service tokens in Coop) |
| `scripts/setup-coop.js` | 264 | Upsert-by-name item types, policies, actions (webhook URLs), rule, queues, appeal + ignore callbacks; export IDs + public key | `ts sync` / `defineTrustAndSafety(config)` |
| `src/coop/config-spec.js` | 85 | Declarative item types, policies (= report reasons), actions → effects, rules, queues | the library's config file |
| `src/coop/client.js` | 65 | REST client, error classification | `client.items.submit / reports.create / appeals.create` |
| `src/coop/outbox.js` | 101 | Transactional outbox + backoff for items/reports/appeals | built-in durable queue (pluggable storage) |
| `src/coop/mapping.js` | 53 | App rows → Coop items, typeId → kind | `defineEntity('post', { toItem, ... })` |
| `src/coop/submissions.js` | 72 | Report/appeal payloads incl. thread + author context | `report(entityRef, reason)` with context resolvers |
| `src/coop/webhooks.js` | 82 | Raw body, RSA verify, dedupe window, dispatch, status codes | `webhookHandler({ onRemove, onSuspend, ... })` middleware |
| `src/moderation.js` | 195 | Idempotent effects, reversal on appeal, report resolution, notifications | effect handlers (app-specific) + built-in report/appeal state machine + notification hooks |
| `src/db.js` (T&S tables) | ~70 of 155 | reports, moderation_actions, appeals, notifications, coop_outbox, webhook_events | library-owned tables/migrations or storage adapter |
| `src/server.js` (T&S routes) | ~120 of 354 | report form/submit, my reports, notifications, account/appeals, suspended gating, item submission on CRUD | `reportRoute()`, `appealRoute()`, `requireNotSuspended()`, ORM hooks |
| `src/views.js` (T&S UI) | ~110 of 231 | report form + reasons, report status list, notifications, moderation history + appeal form, removed/suspended placeholders | client components: `<ReportButton>`, `<ReportDialog>`, `<MyReports>`, `<AppealForm>`, `<ModerationNotice>`, `<SuspendedBanner>` |
| `tests/helpers/coop-moderator.js` + `coop-ui.js` | 155 | Find/lock a job for an item; drive Coop's console | test kit: `moderator.decide(item, 'remove', { policy })` |
| `scripts/install-browser.sh`, `playwright.config.js` | 67 | Chromium without root (user-space libs + fonts) | n/a (environment) |

Roughly **1,300 lines** of integration code, setup and test helpers, for a forum
whose own features are ~400 lines.

## 4. Pain points, ranked

1. **No durable webhook delivery and no way to reconcile** (`[gap:coop]`, log §0, §9).
   Measured: an HTTP 500 from the app got exactly one delivery attempt. A
   decision made while the app restarts is lost to the app; there is no
   redelivery, delivery log, or API-key-readable decision history (the
   activity CSV export and `getRecentDecisions` are session-only). The app
   cannot work around this; it needs Coop changes.
2. **Configuration is GraphQL + human session only** (log §1–2). Provisioning
   needs the admin's password, cookie handling, a different response union
   per mutation, and name-based upserts. ~2 hours and 300+ LOC before the
   first report.
3. **E2E testing of the moderator loop** (log §8). Job URLs need a lock token
   only obtainable via "dequeue oldest"; locks last 10 minutes and hide the
   job from its own reviewer; no sandbox, no "decide job for item X" API, no
   webhook replay. Plus Chromium needed user-space libs and fonts.
4. **Webhook payloads too thin for user-facing messages** (log §5, §7):
   related-item actions (suspend the author) arrive with no policy or reason;
   appeal decisions carry no moderator reason; "Ignore" carries no reporter or
   job; `reportHistory` lacks `reportId`; no decision/job id to group the N
   webhooks of one decision.
5. **Idempotency is entirely on the app** (log §4–5): no `Idempotency-Key` on
   `/report`; no delivery id/timestamp on webhooks (dedupe by body hash + time
   window, because identical bodies can be legitimately different events).
6. **Appeal bookkeeping**: the app must persist Coop action ids and policies
   from webhooks just to submit an appeal later (`actionsTaken`,
   `violatingPolicies`), and must itself know how to undo each action.
7. **Undocumented schema rules**: field roles (`creatorId` must be
   RELATED_ITEM, `parentId` needs `threadId`+`createdAt`), RELATED_ITEM value
   shape, rule-condition JSON, all learned from source and tests.
8. **ID hygiene**: Coop keeps item history forever, so app ids must never be
   reused (local DB resets with autoincrement ids would merge histories).

## 5. ROOST tool gaps (with evidence)

| # | Gap | Evidence |
| --- | --- | --- |
| C1 | Action webhooks are not durably retried; observed 1 attempt on HTTP 500; 4xx never retried; ignore callback has no retry or status check | `server/rule_engine/ActionPublisher.ts` (`withRetries` 5×, ≤500 ms apart; `status>=400&&<500 → false`); probe in log §9; `iocContainer/index.ts` ignore callback |
| C2 | No API-key access to configuration or decision history; the webhook public key is only available via a GraphQL session | `{ myOrg { ... } }` with `X-API-KEY` → `UNAUTHENTICATED "No user in context."`; `GET /api/v1/moderation_activity/export` with API key → 401 |
| C3 | Webhook signature has no timestamp/nonce/delivery id and doesn't cover the URL → replayable indefinitely; a signing failure sends the request unsigned | `services/networkingService/index.ts` (signs body only; "Swallow exception and don't attach a signature header"); E2E replay test |
| C4 | `POST /report` has no client id / idempotency key | `routes/reporting/submitReport.ts` (`reportId = uuidv1()`) |
| C5 | Report answered 201 before enqueue; enqueue errors (e.g. no queue yet) are only `console.error`ed | `submitReport.ts` (response sent, then `ManualReviewToolService.enqueue` in try/catch) |
| C6 | Related-item actions in a decision get no policies/reason; appeal callback has no moderator reason; ignore callback has no reporters/moderator; `reportHistory` has no `reportId`; no job/decision id in any callback | observed webhook bodies (log §5, §7); `ActionPublisher.ts` body; `iocContainer/index.ts` appeal/ignore bodies |
| C7 | Review console opens jobs only via "dequeue oldest" (lock token = reviewer id, 10-min lock, not re-handed to the same reviewer) | `QueueOperations.ts` `MANUAL_REVIEW_LOCK_DURATION_MS = 600_000`, lockToken convention comment ~L1615 |
| C8 | First queue silently becomes the default; no explicit default flag on create | `QueueOperations.ts` `is_default_queue: !orgHasQueuesAlready` |
| C9 | `addPolicies` batch failed one policy with no detail (succeeded alone) | log §2; `graphql/modules/policy.ts` parallel `createPolicy` |
| C10 | Non-CONTENT `additionalItems` silently dropped from report jobs | `submitReport.ts` comment "MRT's additionalContentItems is Content-only" |
| C11 | Appeal job shows "Appeal Created By: Appeal API" instead of the appealing user | review console, appeals queue |
| D1 | Docs: report status 201 vs 204 (`errors.md` says 204) | `docs/api/errors.md` vs `docs/api/report.md` + code |
| D2 | Docs: partial-items shows `Coop-Signature: t=...,v1=...`; the real header is a bare base64 signature | `docs/api/partial-items.md` vs `networkingService` |
| D3 | Docs: "retried up to five times with exponential backoff" overstates delivery | `docs/api/actions.md` vs C1 |
| D4 | No docs for item-type field-role constraints, rule creation via API, or the GraphQL config API | log §2, §10 |

Osprey: evaluated (shallow clone), not used. It is a stream rules engine
(Kafka, Druid, MinIO, Zookeeper, its own UI) with no documented Coop hand-off;
Coop's own rule engine covers this app's proactive needs on the same items
moderators review. See log §10.

## 6. What I'd want from a library

**Config as code.** One file declaring entities (field mapping to Coop item
types), report reasons (→ policies), enforcement actions (→ Coop actions with
effect names), rules, queues, appeals. A `sync` CLI that provisions Coop
idempotently (stable external keys, not names), caches IDs and the webhook
key, and shows a diff before applying. (Needs C2 fixed to avoid a human password.)

**Server API** (Node first):

```ts
const ts = createTrustAndSafety({ coop: { url, apiKey }, storage: sqliteAdapter(db), config });
ts.entities.post.submit(post)              // on create/edit/delete (or ORM hooks)
await ts.reports.create({ reporter: user, target: ts.ref('comment', id), reason: 'spam', details })
await ts.appeals.create({ user, decisionId, reason })
ts.reports.listFor(user); ts.decisions.listFor(user)   // "My reports" / "Account"
ts.isSuspended(user)  // + requireNotSuspended() middleware
```

with a built-in durable outbox, globally-unique id helpers, and context
builders (thread / author history) per entity.

**Webhook handler**: `app.use('/webhooks/coop', ts.webhooks({ effects: { removeContent, restoreContent, suspendUser, unsuspendUser, warnUser } }))`
handling raw-body capture, signature verification (missing header = reject),
dedupe, dispatch by Coop action id *and* item kind, automatic appeal reversal
(calls the paired `restore*` effect), report resolution, and
reporter/author notification events (`ts.on('report.resolved', ...)`,
`ts.on('decision.applied', ...)`) so apps plug in their own channel.

**Client components**: `<ReportButton target=...>` + `<ReportDialog>` (reasons
from config), `<MyReports>`, `<ModerationNotice>` ("removed by moderators",
"only you can see this"), `<SuspendedBanner>`, `<AppealForm decision=...>`,
a notifications hook. Server-rendered and React variants.

**Dev/test tooling**: a test kit that acts as the moderator
(`await moderator.decide(ts.ref('post', id), 'removeContent', { policy: 'spam' })`)
through the API, plus optional UI-driving helpers; a local webhook
inspector/replayer; a `doctor` command checking Coop reachability, queues,
callbacks, signing key, and that the callback URL is reachable from Coop;
and `ts.reconcile(since)` once Coop exposes decision history by API key.

**Asks for Coop** (to make the library possible rather than heroic): C1
durable delivery + delivery log/replay; C2 API-key/service-account config and
decision history; C3 timestamped signatures with delivery ids; C4 idempotency
keys; C6 richer payloads (decision/job id, policies and reason on every action
of a decision, reason on appeals, reporters and report ids on ignore); C7 open
a job by item for reviewers and tests.

## 7. Test results

`pnpm test:e2e`: 11 tests, real app + real Coop API/worker + Coop review
console in Chromium. Moderator decisions are made by clicking through Coop's
UI; the job is located and locked through Coop's GraphQL API. Run twice back
to back to check re-runnability (both green):

```
Running 11 tests using 1 worker
  ✓   1 appeals.spec.js › removed post is restored when the moderator accepts the appeal
  ✓   2 appeals.spec.js › suspension stands when the moderator rejects the appeal
  ✓   3 integration-edges.spec.js › proactive: a post matching a Coop rule is removed automatically (no human)
  ✓   4 integration-edges.spec.js › webhooks: unsigned or forged requests are rejected; a replayed signed request is deduped
  ✓   5 integration-edges.spec.js › two reporters, one Coop job: one decision resolves both reports
  ✓   6 integration-edges.spec.js › author edits a reported post: moderator reviews the reported version; removal still applies
  ✓   7 integration-edges.spec.js › author deletes a reported post before review: decision is still recorded, reporter notified
  ✓   8 report-loop.spec.js › reported post is removed by a moderator; author and reporter are notified
  ✓   9 report-loop.spec.js › reported user is suspended from the Coop console; reporter notified
  ✓  10 report-loop.spec.js › reported comment is ignored by the moderator; reporter told no violation, comment stays
  ✓  11 report-loop.spec.js › moderator warns the author of a reported comment; comment stays, author warned
  11 passed (55.9s)
```

Not automated: Coop-down (outbox retry) and app-down (lost webhook) scenarios;
the latter was measured manually (log §9).
