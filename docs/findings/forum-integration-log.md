# Integration log: Forum (App A) <-> ROOST Coop

Record of the forum app (App A) built directly against Coop, before tskit existed; tskit's design
(`../design.md`) starts from it. Paths refer to that app's code. The example apps
are `examples/<framework>`, specified in `examples/shared/SPEC.md`.

Written as I go. Tags: `[glue]` code I had to write that a library would own,
`[pain]` friction, `[gap:coop]` / `[gap:docs]` gaps in ROOST tools/docs,
`[decision]` a choice I made, `[time]` notable time sink. Effort is rough
wall-clock for me (an agent that reads code fast; a human would be slower).

## 0. Orientation (~20 min)

- `[decision]` Stack: Express 5 + server-rendered HTML (template literals),
  SQLite via Node 24's built-in `node:sqlite` (no native deps), Playwright for
  E2E. Only two runtime deps (`express`) / one dev dep (`@playwright/test`).
- Read `~/coop/docs/api/*.md`, `docs/user/{concepts,reports,appeals,review-console,administration}.md`,
  `docs/development/api-auth.md`, then the actual route code
  (`server/routes/reporting/*.ts`, `server/rule_engine/ActionPublisher.ts`,
  `server/iocContainer/index.ts` decision callbacks) because the docs left
  questions open (see below).
- `[gap:docs]` `docs/api/errors.md` says report submissions return `204 No Content`;
  `docs/api/report.md` and the code (`submitReport.ts`: `res.status(201).json({reportId})`)
  say `201` + `{reportId}`. Appeals do return 204.
- `[gap:docs]` `docs/api/partial-items.md` shows `Coop-Signature: t=1234567890,v1=5f7d8e9...`
  (Stripe-style, with timestamp). The real header (`services/networkingService/index.ts`)
  is a bare base64 RSASSA-PKCS1-v1_5/SHA-256 signature of the body, no timestamp.
- `[gap:coop]` Webhook signatures have **no timestamp / nonce / delivery id**, so a
  captured request can be replayed forever (until key rotation). The app has to
  build its own replay/duplicate protection (I dedupe on a hash of the body; see §Webhooks).
- `[gap:coop]` If signing fails (e.g. org has no signing keys) Coop *silently
  sends the request unsigned* (`networkingService/index.ts` "Swallow exception and
  don't attach a signature header"). Receivers must therefore treat a missing
  header as a hard failure, never "optional".
- `[gap:coop]` Action webhook "retries" (`ActionPublisher.ts` `withRetries({maxRetries:5, initialTimeMsBetweenRetries:5, maxTimeMsBetweenRetries:500})`)
  are in-process and span ~2.5 s total. Docs say "retried up to five times with
  exponential backoff", which is technically true but implies durable delivery.
  If the app is down for a deploy (> a few seconds) the moderator's decision is
  **lost** (only logged as a failed action execution). A 4xx is treated as final
  (no retry). The ignore callback has no retry and no status check at all; the
  appeal callback throws on non-2xx but also isn't retried durably.
- `[gap:coop]` Report enqueue into the review queue happens *after* the 201 is sent
  (`submitReport.ts`), and enqueue failures are swallowed with `console.error`
  (e.g. "no default queue"). A 201 therefore does not mean the report reached a
  moderator. The app can't detect this.

## 1. Coop org + auth (~10 min)

- Created org **Forum Example** / admin `forum-admin@example.com` with
  `node ./build/bin/create-org-and-user.js`. It prints the org id + one API key
  once. I wrote them to `examples/forum/.env` (gitignored).
- `[pain]` Two different auth systems: the REST API uses `X-API-KEY`, but
  *everything needed to configure an org* (item types, actions, policies,
  queues, routing rules, appeal settings, ignore callback, reading the webhook
  public key) is GraphQL-only and needs a **user session cookie** (`login`
  mutation -> `connect.sid`). API keys are rejected on those resolvers. So a
  setup script must hold a human admin's password. `[gap:coop]` no API-key (or
  service-account) access to config; no REST config endpoints except read-only
  `GET /item_types`, `/policies`, `/actions`.
- The org comes with a default `User` item type (`isDefaultUserType: true`,
  single optional field `name`) and built-in actions; no queues, no policies.

## 2. Provisioning Coop config as code (~45 min) — `scripts/setup-coop.js`, `scripts/coop-admin.js`, `src/coop/config-spec.js`

- `[glue]` ~230 LOC: a GraphQL session client (`coop-admin.js`, login + cookie
  juggling) and an idempotent "ensure" script that upserts by *name*: item
  types, policies, actions, queues, appeal settings, ignore callback; then
  reads back IDs + the webhook public key into `.data/coop.json` for the app.
  A library should own exactly this ("declare your T&S config, we sync it").
- `[pain]` Every mutation returns a different union (`MutateActionResponse`,
  `MutateContentItemTypeResponse`, `CreateManualReviewQueueResponse`,
  `AddPoliciesResponse{failures}` ...); success/error has to be checked per
  type. No upsert-by-name / external key anywhere, so idempotency is
  "list everything, find by name, create or update". Renaming in the UI breaks it.
- `[gap:coop]` `addPolicies` creates a batch in parallel; one of four failed
  with no useful detail on my first run, and succeeded when retried alone.
  Script now creates policies one by one (`setup-coop.js`).
- `[pain]` Field roles are strict and under-documented: `creatorId`,
  `threadId`, `parentId` must be `RELATED_ITEM` fields; `parentId` requires
  `threadId` + `createdAt`; `threadId` requires `createdAt`
  (`moderationConfigService/modules/itemTypeSchemaValidation.ts`). Found by reading code.
  RELATED_ITEM values are `{ id, typeId, name? }` with `typeId` one of the org's
  types (`fieldTypeHandlers.ts`).
- `[decision]` Item types: reuse the org's default **User** type (adding
  `username`/`bio`/`joinedAt`/`suspended`), plus **Post** and **Comment**
  CONTENT types with `author` (creatorId), `createdAt`, `deleted` (isDeleted),
  `url`. Comment's `post` field is the `threadId` role pointing at the Post
  item (Coop doesn't check that the target is a THREAD kind). I didn't model
  Post as THREAD: it's content that gets reported/removed itself.
- `[decision]` One webhook URL per action, `/webhooks/coop/action/<effect>`,
  so the app never needs Coop action IDs to dispatch. (It still stores the
  Coop action id it was given, because the Appeal API wants `actionsTaken`.)
- `[gap:coop]` Queues: the *first* queue an org creates silently becomes its
  default queue (`QueueOperations.ts` `is_default_queue: !orgHasQueuesAlready`);
  same for the first appeals queue. There's no "set default" in the create
  input, and before a queue exists reports are accepted (201) and then
  dropped with a server-side `console.error` (see §0).
- `[pain]` Updating an item type always bumps its version, even when nothing
  changed; harmless but noisy on every `setup:coop` run.
- `[decision]` Setup writes the webhook public key to `.data/coop.json`
  (fetched via `myOrg { publicSigningKey }`); there is no REST endpoint for it.

## 3. App data model + Coop mapping (~40 min) — `src/db.js`, `src/coop/mapping.js`

- `[decision]` Coop item id == app primary key; no id mapping table. Item type
  id comes from `.data/coop.json`.
- `[pain]` **IDs must be globally unique, never reused.** Coop keeps item
  history/strikes/decisions forever. With SQLite autoincrement ids, resetting
  the local DB (which tests and devs do constantly) would make post `1` in the
  new DB inherit the old post `1`'s Coop history. Switched to random ids
  (`newId()` in `db.js`). A library should enforce/namespace this.
- `[glue]` `mapping.js` (~70 LOC): `userItem`, `postItem`, `commentItem`, and
  `kindFor(typeId)` for the reverse direction (webhook -> app table).

## 4. Outbound: items, reports, appeals (~45 min) — `src/coop/client.js`, `src/coop/outbox.js`, `src/coop/submissions.js`

- `[glue]` `client.js` (~70 LOC) REST client with error classification
  (429/5xx/network = retryable, 4xx = permanent).
- `[glue]` `outbox.js` (~110 LOC) transactional outbox in SQLite: the report
  row and its Coop payload commit together; a 1 s loop + immediate "kick"
  delivers with exponential backoff, marks reports/appeals `failed` after 10
  attempts or a 4xx. Reporting never blocks on or fails because of Coop.
- `[gap:coop]` `POST /report` has **no client-supplied id / idempotency key**:
  every call mints a new `reportId`. A retry after a timeout creates a duplicate
  report (Coop merges same-item reports into one job, so a reviewer sees the
  report history entry twice). Appeals do take a client `appealId`.
- `[glue]` `submissions.js` (~80 LOC) builds report payloads with context:
  - comment report: `reportedItemThread` = last 20 comments on the post
    (chronological), `reportedItemsInThread` = the reported comment,
    `additionalItems` = the parent post;
  - user report: `additionalItems` = the user's 5 latest posts + comments.
    `[gap:coop]` non-CONTENT `additionalItems` (e.g. USER) are silently dropped
    from the review job (`submitReport.ts` comment says so; docs don't).
  - `[decision]` The payload is built and stored **at report time** (snapshot):
    the moderator sees what the reporter saw even if the author edits later.
- `[decision]` Proactive submission: every user signup, post/comment create,
  edit and delete goes to `POST /items/async` through the outbox. Deletes set
  the `deleted` (isDeleted role) field. Edits of *removed* content are blocked
  app-side.

## 5. Inbound webhooks (~40 min) — `src/coop/webhooks.js`, `src/moderation.js`

- `[glue]` `webhooks.js` (~90 LOC): raw-body capture (must be mounted before
  any body parser), RSA signature check with `crypto.verify('sha256', raw, pubkey, sig)`,
  dedupe, per-kind dispatch, status-code policy (401 bad signature, 500 on our
  errors so Coop retries, 200 otherwise including "ignored" events).
- `[glue]` `moderation.js` (~200 LOC): idempotent effects
  (`remove-content`, `suspend-user`, `warn-user`), "ignore" handling,
  appeal decisions (reverse the original action on ACCEPT), and all
  reporter/author notifications.
- Observed payloads (first real decision through the UI, "Remove content" + "Suspend user"
  on the associated author):
  - `remove-content`: `{action:{id}, actorEmail, creator:{id,typeId}, custom:{reason, reportHistory:[{reason, reporter:{id,typeId}}]}, decisionReason, item:{id,typeId,typeName}, policies:[{id,name,penalty}], rules:[], userStrikeCount}`
  - `suspend-user` (chosen via "Associated User -> Suspend user" in the same
    decision): **`policies: []`, no `decisionReason`, no `custom.reportHistory`**.
    `[gap:coop]` the policy/reason the moderator picked aren't propagated to
    related-item actions, so the suspended user's notice can't say why.
  - `[gap:coop]` One moderator decision fans out into N independent webhooks
    with **no shared decision/job id**, no delivery id, no timestamp. The app
    can't group them ("your post was removed *and* your account suspended")
    or tell a redelivery from a legitimately repeated action.
  - `[gap:coop]` `custom.reportHistory[]` entries have `reason` + `reporter`
    but **not the `reportId`** Coop returned from `POST /report`, so the app
    can't mark exactly the reports that were reviewed. I resolve all of the
    target's reports that Coop had accepted (`status='submitted'`).
  - The "Ignore" callback body is just `{id, typeId, data}`: no reporters,
    no moderator, no reason, no job id.
- `[decision]` Dedupe: sha256(kind + raw body) within a 10-minute window
  (Coop's own retries span seconds). Not a permanent key, because Coop bodies
  are not unique: "remove under Spam by X" twice (after an appeal restore and a
  new report) is byte-identical. Effects are idempotent anyway.
- `[decision]` Reporter notification is entirely app-side: on any decision for
  an item, resolve its open reports and notify each reporter
  ("action taken" vs "no violation"). This works for Ignore too, which carries
  no reporter info.

## 6. Moderator workflow in Coop's review console (~30 min to learn, observed via Playwright)

- Reports land in **Forum reports** (default queue). The job page shows the
  report (time, reporter, reason, policy, report count), the reported item's
  fields, the **Associated User** (resolved from the `author` creatorId field)
  with buttons for user-level actions (`Suspend user`, `Warn user`,
  `Enqueue Item to Manual Review`), "Additional Items From This User", and a
  decision panel: `Ignore`, every custom action enabled for the item type,
  `Move`, a policy picker, a free-text reason, `Submit`.
- Appeals land in **Forum appeals**; decisions are `Accept Appeal`,
  `Reject Appeal`, `Move`. The page shows "Reason for Appeal", "Actions Taken",
  "Recent Actions on this Post" (with the original moderator).
  `[gap:coop]` "Appeal Created By" shows "Appeal API", not the appealing user.
- `[pain]` A job URL needs a lock token, and the only way to get one is
  `dequeueManualReviewJob` (oldest first). There is no "open job for item X".
  Convention in code: `lockToken === reviewer's user id`
  (`QueueOperations.ts` ~1615), and a job you've dequeued stays locked to you
  for 10 min (`MANUAL_REVIEW_LOCK_DURATION_MS = 600_000`) and is *not handed
  out again* to you by dequeue. Matters a lot for E2E (§8).
- Related-item actions (author suspension while reviewing a post) produce a
  second webhook without policy/reason (§5).
- `[gap:coop]` The appeal decision callback carries only
  `{appealId, appealDecision, item, appealedBy, custom}`: **no moderator reason**
  (I typed "Hobby post, not spam"; it is not delivered). The app can only say
  "accepted"/"upheld", not why.
- Observed (E2E `integration-edges.spec.js`): when the author edits a post after
  it was reported, the job's **Reported Post** section shows the snapshot sent
  with the report, while **Additional Items From This User** shows the latest
  version we re-submitted via `/items/async`. Reasonable, but nothing tells the
  moderator that the two differ.

## 7. Appeals (~40 min) — `src/server.js` (/account, /appeals), `src/coop/submissions.js#buildAppeal`, `src/moderation.js#applyAppealDecision`

- `[glue]` Every applied action is recorded in `moderation_actions` with the
  Coop action id + policies from the webhook, because the Appeal API needs
  `actionsTaken` (Coop action ids) and `violatingPolicies`, i.e. the app must
  persist what Coop told it in order to hand it back later. Coop already has
  this (it shows "Recent Actions on this Post"); an appeal API keyed on the
  item (or on an action-execution id included in the webhook) would remove
  this bookkeeping.
- `[decision]` One appeal per moderation action (unique index); appeals use
  the app's own id as `appealId`, which Coop echoes back. Suspended users can
  still reach `/account` and `/appeals` (everything else requires an active account).
- On ACCEPT the app reverses its own effect (restore post / unsuspend) and
  re-submits the user item (`suspended:false`). Coop does **not** tell the app
  what to undo; the app maps appeal -> original action itself.
- `[gap:coop]` Appeals need `has_appeals_enabled` + a callback URL
  (`updateHasAppealsEnabled`, `updateAppealSettings`) *and* an appeals queue,
  none of which exist for a new org; nothing errors if they're missing until a
  moderator decides (`iocContainer/index.ts` throws "No Appeal Callback URL set").

## 8. E2E testing (~2 h total, the biggest time sink) — `tests/`, `playwright.config.js`, `scripts/install-browser.sh`

- `[decision]` Moderator decisions are made by **driving Coop's real review
  console with Playwright** (`tests/helpers/coop-ui.js`): it is the path a real
  moderator takes and it exercises Coop's own decision -> webhook code. The
  helper uses Coop's GraphQL API only to *find and lock* the right job
  (`tests/helpers/coop-moderator.js`), because the UI only offers "next job".
  The helper also waits for the `submitManualReviewDecision` GraphQL response
  and asserts `success`, so a UI failure doesn't look like a webhook failure.
- `[time]` Chromium wouldn't start: the container lacks `libnss3`, `libgbm`,
  ... and has no fonts at all. `--with-deps` needs root. Workaround
  (`scripts/install-browser.sh`): `apt-get download` the .debs, `dpkg-deb -x`
  into `./.playwright-libs`, point `LD_LIBRARY_PATH` at them, and write a
  `fonts.conf` with DejaVu for `FONTCONFIG_FILE`. Without fonts, Coop's UI
  renders text with zero width and Playwright reports every button as "not
  visible" — confusing failure mode (~30 min).
- `[time]` Job locks (§6): exploratory runs left jobs locked to the admin for
  10 minutes, invisible to further dequeues. Helper falls back to reopening
  with `lockToken = userId` when `getExistingJobsForItem` shows the job.
- `[decision]` Re-runnability: unique usernames/titles per test (`uniq()`),
  random app ids, fresh SQLite DB per run (`.data/e2e.sqlite`), and
  `globalSetup` empties both Coop queues (`deleteAllJobsFromQueue`) so leftovers
  from aborted runs can't be dequeued first. Coop data otherwise accumulates
  in the dedicated org (items, decisions); nothing depends on it being empty.
- `[decision]` `workers: 1` — tests share one org's queues and the same
  moderator account (locks are per-reviewer).
- Async waits: report -> job is async (reports go through Coop's enqueue after
  the 201), webhook delivery is async; tests poll the app's UI
  (`expect(...).toPass`) rather than sleeping. A gated `/_debug/state`
  endpoint (`ENABLE_DEBUG_ROUTES=1`) exposes outbox/webhook rows for the
  replay test.
- `[pain]` Testing failure modes is hard without hooks in Coop: no way to
  make Coop redeliver a webhook, no delivery log API, no "test webhook" button,
  no sandbox/time control. The replay test re-sends a real signed request
  captured by the app.
- Not automated (would need to stop the app or Coop mid-test): outbox retry
  when Coop is down, webhook loss when the app is down. Verified manually, see §9.

## 9. Webhook delivery guarantees, measured (~20 min)

- `[gap:coop]` Probe: a throwaway action pointed at a local server returning
  HTTP 500, triggered with `bulkExecuteActions`. **Coop made exactly one
  delivery attempt** (two trials, waited 15 s). The source
  (`ActionPublisher.ts` `withRetries(maxRetries:5 ...)`) suggests up to 5
  quick retries; either way there is no durable retry, no dead-letter, no
  redelivery API. A moderator decision made while the app is restarting is
  simply lost on the app side; Coop records it as a failed action execution.
  The app has no way to reconcile (no "list decisions since T" API with
  item ids for the REST key). This is the most serious gap for a production
  integration.
- `[gap:coop]` The signature covers only the body, not the URL path. A signed
  `remove-content` body POSTed to the `suspend-user` URL verifies fine. My
  handlers check the item kind per effect, which neutralises it here; a
  library must not route on the URL alone.

## 10. Proactive rules (~25 min) — `src/coop/config-spec.js#rules`, `scripts/setup-coop.js`

- `[glue]` Rule "Auto-remove crypto giveaway scams": `TEXT_MATCHING_CONTAINS_TEXT`
  on `body` of Post and Comment -> action `Remove content`, policy Spam.
  Condition shape (`{input:{type:'CONTENT_FIELD', name, contentTypeId}, signal:{id: JSON.stringify({type}), type}, matchingValues:{strings}}`)
  found in `server/test/integ/rule-change.integ.test.ts`; not documented.
  `[gap:docs]` No docs for creating rules via API at all.
- Works end to end: new post -> outbox -> `/items/async` -> worker -> rule ->
  webhook with `rules:[{id,name}]` and no `actorEmail`; the app words the
  author notification as "Our automated filters removed ..." in that case.
- `[decision]` Not using Osprey. Cloned it (`~/osprey-forum`) to check:
  it's a separate event-stream rules engine (Kafka, Druid, MinIO, Zookeeper,
  Postgres, its own UI; rules in SML) with no Coop integration documented.
  For a forum this size, Coop's built-in rule engine covers proactive checks
  on the same items moderators review, with one integration surface. Osprey
  would earn its place for high-volume behavioural signals (rate/velocity
  rules over event streams), which this app doesn't have.

## 11. Wrap-up

- Total wall-clock ≈ 7–8 h agent time; rough split: Coop orientation/code
  reading 1 h, config provisioning 1 h, app + glue 2.5 h, E2E (incl. browser
  environment and job-lock issues) 2 h, probes/log/findings 1 h.
- Final suite: 11/11 E2E tests pass, twice in a row (see `forum-findings.md` §6).
