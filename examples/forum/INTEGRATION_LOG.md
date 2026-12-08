# Integration log: Forum (App A) <-> ROOST Coop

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
