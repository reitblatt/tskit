# Integration log: photos example (App B)

Running log, written while building. Each entry is tagged and has a rough effort estimate.
Tags: `[decision]` design choice, `[glue]` code I had to write that a library could own,
`[pain]` friction, `[gap:coop]` / `[gap:hma]` missing or wrong in the ROOST tool itself,
`[docs]` docs missing/wrong, `[time]` notable time sink.

Times are wall-clock estimates for an engineer who already knows Node/Express but not Coop/HMA.

---

## 1. Discovery (before writing code)

### 1.1 [time] Reading docs and source to learn the shape of the integration (~1.5 h)
Docs read: `coop/docs/api/*.md`, `docs/integrations/{README,hma,hma-clip,custom}.md`,
`docs/development/api-auth.md`. The REST docs are decent for *sending* data. Almost everything
about *configuring* Coop (item types, actions, rules, queues, banks, routing, appeals) is UI-only
in the docs; doing it programmatically required reading `server/graphql/modules/*.ts` SDL and the
client's `RuleFormUtils.ts` to learn the condition JSON shape. That is the single largest discovery
cost.

### 1.2 [gap:coop] No usable image classifier without paid/approved third-party keys
`server/services/signalsService/types/SignalType.ts`: image classifiers are
`GOOGLE_CONTENT_SAFETY_API_IMAGE` (needs Google approval) and `OPEN_AI_*_IMAGE_MODEL`
(OpenAI key; CSAM model needs OpenAI approval). Built-in free image signals are only
`IMAGE_SIMILARITY_MATCH` / `IMAGE_SIMILARITY_DOES_NOT_MATCH` (HMA PDQ) and `IMAGE_CLIP_MATCH`
(needs the heavy CLIP HMA build; `GET :9876/c/signal_type` here lists only `pdq`, `video_md5`).

Options for a self-hosted classifier:
- `CUSTOM` signal type ("any custom signal the user exposes with a REST API endpoint") exists in
  the type list, but `signals/CustomSignal.ts` is literally `class UnusedCustomSignal` with
  `getDisabledInfo() -> { disabled: true, disabledMessage: 'Custom signals are not supported yet' }`
  and `run()` throws `Not implemented`. **There is no way to point Coop at an HTTP classifier.**
- Plugin integrations (`docs/integrations/custom.md`) need an npm package installed into the Coop
  server, an entry in `server/integrations.config.json`, and a server restart. That is an operator
  action on Coop, not something an app developer can do through an API, and I'm not allowed to
  modify/restart Coop here. The only installed plugin is `coop-integration-example`
  (`RANDOM_SCORE`, `RANDOM_SIGNAL_SELECTION`): random numbers, not a classifier.

[decision] I do **not** fake a classifier in the app. Classification-like routing uses what is real:
HMA PDQ banks (a "known-bad" block bank and a "needs-review" graylist bank), a Coop text rule on the
caption, user reports, and manual review. Recorded as the top ROOST gap: *an app developer cannot
plug in an image classifier over HTTP*.

### 1.3 [gap:coop] Sync endpoint can't hash images; async endpoint has no completion event
- `POST /api/v1/items/async/` hashes images via HMA **inline in the request handler** (before the
  202, `routes/items/submitItems.ts` -> `addHashesToImageFields`), but rule results only come back as
  action webhooks, and only if some rule fires an action. There is no "processing finished, nothing
  matched" callback and no REST endpoint to read an item's rule outcome with the API key.
- `POST /api/v1/content/` (legacy, sync) returns `actionsTriggered` but does not hash images
  (docs say so; confirmed: `routes/content/submitContent.ts` never calls `addHashesToImageFields`), so
  `IMAGE_SIMILARITY_MATCH` rules can't run there (`ImageSimilarityMatch.ts` throws
  "No hashes found in image value"). Clients can't pass precomputed hashes either: image fields are
  coerced from a URL string only (`fieldTypeHandlers.ts: coerceMediaUrlInput`).

Consequence: **pre-publish blocking cannot be done through Coop.** An app that wants "never publish a
known-bad image" must call HMA itself, synchronously, at upload time.

### 1.4 [decision] Talk to HMA directly for the synchronous gate, to Coop for everything else
- Upload path: app -> HMA `GET /m/lookup?url=...&banks=<my banks>` (sync, ~tens of ms) to block
  known-bad matches *before* anything is visible, and to hold graylist matches.
- Then app -> Coop `POST /items/async` for the record, rules (which re-check the same banks plus
  caption rules), strikes, review queues, and moderator decisions coming back as webhooks.
- Banks are **created through Coop** (GraphQL `createHashBank`) so they appear in Coop's rule
  builder; Coop names them `COOP_<ORGID>_<NAME>` in HMA. The app reads the `hma_name` back from Coop.

Why not HMA only: then there is no review UI, no audit, no strikes. Why not Coop only: no
synchronous answer (1.3), and no way to add content to a bank (1.5).
What an app developer had to learn about HMA as a result: bank naming, `/m/lookup` params, the
`banks=` restriction (below), index rebuild latency (below), and `POST /c/bank/{name}/content`.
A library should hide all of it.

### 1.5 [gap:coop] No "add this image to a bank" anywhere in Coop's API or review flow
`HmaService.addContentToBank` exists (`server/services/hmaService/index.ts`), but it is only used by
the CLI `bin/seedClipBankLib.ts`. There is no GraphQL mutation, REST route, built-in action type, or
review-console button to bank an item. Action types are only `CUSTOM_ACTION`, `ENQUEUE_TO_MRT`,
`ENQUEUE_TO_NCMEC`, `ENQUEUE_AUTHOR_TO_MRT` (`graphql/modules/action.ts`).
[decision] Model "Remove and ban image" as a custom action whose webhook makes the **app** call HMA
`POST /c/bank/<hma_name>/content` with the image bytes. Moderators pick it in the review console like
any other action.

### 1.6 [gap:hma] Lookups are not tenant-scoped unless the caller passes `banks=`; no auth
HMA has no authentication (docs/integrations/hma-clip.md says so). `GET /m/lookup` without `banks=`
searches every bank of every Coop org on that HMA. Coop's own `checkImageMatchWithDetails` calls
`lookupContent` *without* `hmaBankIds` and filters afterwards. My app always passes `banks=`.
An app talking to a shared HMA could also read/delete other orgs' banks. For a library: HMA must sit
behind something that scopes by tenant (Coop, or a proxy), not be handed to app developers raw.

### 1.7 [gap:hma] Newly banked content is not matchable for up to ~3 minutes
`coop/hma/omm_config.py`: `TASK_INDEXER_INTERVAL_SECONDS = 120`, `TASK_INDEX_CACHE_INTERVAL_SECONDS = 60`.
`GET /m/index/status` shows `built_to`/`size`. There is no endpoint to force a rebuild. So
"moderator bans image -> identical re-upload is blocked" has a window of up to ~3 min where the
re-upload passes. Tests have to wait for the index (see testing section).

### 1.8 [gap:coop] Webhook delivery: short retries, no event id, no replay protection
`rule_engine/ActionPublisher.ts`: `withRetries({maxRetries: 5, initialTimeMsBetweenRetries: 5,
maxTimeMsBetweenRetries: 500})`, so all retries are spent within ~2 s; 4xx is not retried at all.
If the app is down for a deploy, the moderator's decision is lost (only visible in Coop's action
logs). The body carries no event/decision id, so the app can't dedupe precisely; the signature
(`Coop-Signature`, RSASSA-PKCS1-v1_5/SHA-256 over the raw body) has no timestamp, so a captured
request can be replayed indefinitely. `docs/api/partial-items.md` shows a `t=...,v1=...` header
format that doesn't match what `networkingService` actually sends (plain base64).

### 1.9 [gap:coop] "Ignore" decisions use a separate, org-wide, unsigned-shape callback
A moderator's "Ignore" (= content is fine) does not go to any action URL. It goes to the org-wide
`ignoreCallbackUrl` (`updateIgnoreCallbackUrl` mutation, no docs), with a different body
(`{id, typeId, data}`, no action/policy/actor), sent once with no retries
(`iocContainer/index.ts` ~L1145), and the URL is cached for 10 min (`freshUntilAge: 600`). For a
quarantine flow "ignore" is the *restore* decision, so the app needs a second webhook handler.

## 2. Provisioning Coop (scripts/setup-coop.js)

### 2.1 [pain][glue] Config is GraphQL-only and needs a logged-in *user* session (~1.5 h)
`scripts/setup-coop.js` (~290 LOC) + `src/ts/coopGraphql.js` (~45 LOC). The org API key only works
for the handful of REST endpoints; item types, actions, policies, banks, rules, queues, appeal
settings and the ignore callback are GraphQL mutations that require `login` (email + password ->
`connect.sid` cookie). So CI/provisioning needs a human account's password in `.env`. No upsert or
declarative config: every object is "list, find by name, create if missing". The union return
types (`... on MutateXSuccessResponse { data { id } }`) and interface fragments
(`... on ActionBase { id name }` because `Action` is a union) took a couple of failed runs to get
right. GraphQL errors come back with full server stack traces in dev mode; I trimmed them.

### 2.2 [docs] Rule condition JSON is undocumented
Learned from `client/src/webpages/dashboard/rules/rule_form/RuleFormUtils.ts` and
`server/services/orgAwareSignalExecutionService/signalExecutionService.ts`:
`{ input: { type: 'CONTENT_FIELD', name: 'image', contentTypeId }, signal: { id: JSON.stringify({type}), type },
matchingValues: { imageBankIds: ['<coop bank id as string>'] } }`. The signal `id` is itself a JSON
string. Bank ids are numeric DB ids passed as strings (the loader falls back to lookup-by-name).

### 2.3 [docs] `data.images` vs any IMAGE field
`docs/api/items.md` says hashing is triggered by `data.images` (array of URLs). The code
(`routes/items/hashImageFields.ts`) hashes *every* IMAGE/MEDIA-typed field in the schema, any name,
single or array. I used a single required field `image: IMAGE`. Docs are misleading.

### 2.4 [decision] Item type design
`Photo` (CONTENT): `image` IMAGE (required), `caption` STRING, `owner` RELATED_ITEM -> default User
type (role `creatorId`), `uploadedAt` DATETIME (role `createdAt`), `caption` as `displayName`.
Users are submitted as items of the org's default `User` type on signup (`moderation.onSignup`) so
the creator resolves in the review console and strikes have a target. `USER_ID` field type is marked
deprecated in code (`fieldTypeHandlers.ts` TODO COOP-745), so RELATED_ITEM.

### 2.5 [decision] Action design: one webhook URL, effect in `callbackUrlBody`
Five custom actions (Remove photo [strikes], Remove photo and ban image [strikes], Hold photo for
review, Approve photo, Suspend uploader), all pointing at `/webhooks/coop/action`, each with
`callbackUrlBody: { effect: '<name>' }`. Coop merges that into the webhook's `custom` object, so the
handler dispatches on a stable string, not on opaque action ids from config. This is a nice
pattern a library could standardise.
Coop automatically attached its built-in actions (Enqueue to MRT/NCMEC/author) to the new item type;
my attempt to `updateAction` the built-in enqueue action failed with "Action not found" (built-ins
aren't updatable) but was unnecessary.

### 2.6 [decision] Rules
- *Known-bad image match* (IMAGE_SIMILARITY_MATCH, known-bad bank) -> Remove photo.
- *Needs-review image match* (graylist bank) -> Hold photo + built-in Enqueue to MRT.
- *Caption review terms* (TEXT_MATCHING_CONTAINS_TEXT on caption) -> Hold photo + Enqueue to MRT.
"Enqueue to MRT" is a built-in action that does **not** call the app, so a rule that sends to
review must also fire a custom "Hold" action, or the app never learns the item is under review.
[gap:coop] no "item entered review" event.

### 2.7 [pain] Two queues; the first one created becomes the default
`createManualReviewQueue` has no `isDefault` flag; the first non-appeals queue and the first
appeals queue an org creates become defaults (`QueueOperations.ts`, `is_default_queue: !orgHasQueuesAlready`).
A fresh org has **no queues**, so enqueue actions would fail until one exists. Not documented.

### 2.8 [gap:hma][time] HMA in Docker can't fetch `localhost` media URLs (~30 min)
First end-to-end try: the caption rule fired, the image rules silently didn't. Cause: Coop hashes by
asking HMA `GET /h/hash?url=...`; HMA runs in a container, so `http://localhost:4200/...` is the
container itself. `hashImageFields.ts` swallows the failure (`hashes: {}`), then
`ImageSimilarityMatch` throws "No hashes found", and the rule just doesn't match. **No error is
visible anywhere the app developer can see.** Fix: `MEDIA_BASE_URL=http://172.18.0.1:4200`
(Docker bridge gateway, reachable from HMA, Coop and the local browser). A library's dev tooling
should check media reachability *from HMA* at startup.

### 2.9 [glue] Bank seeding goes straight to HMA, then waits for the index
`setup-coop.js` adds the seed images with `POST /c/bank/<hma_name>/content` (Coop can't), records
them in `coop-config.json` for idempotency (HMA has no "find content by my id" lookup), then polls
`/m/lookup` until the index includes them. First run waited ~30-90 s.

## 3. App build (src/)

### 3.1 [decision] Pre-publish gate = synchronous HMA; post-publish = Coop webhooks (both supported)
`src/ts/moderation.js#upload`: store file -> HMA `/m/lookup` (bytes, `banks=` my two banks) ->
- known-bad match: `blocked` (never visible to anyone but the uploader; notify),
- graylist match: `held` (owner-only; notify),
- no match: `published`,
- HMA error/timeout (5 s): `held` with "pending automated checks" (fail closed-to-owner, not open).
Then *always* submit to Coop via the outbox. Coop rules re-run the same bank matches plus caption
rules and send webhooks: `remove` for known-bad (no-op on an already-blocked photo, but it records
the enforcement needed for an appeal and applies a strike), `hold` for graylist/caption matches.
So the app supports both pre-publish blocking (HMA) and post-publish takedown/quarantine (Coop).
Measured: HMA lookup 10-40 ms per upload; Coop `/items/async` 60-600 ms (it hashes the image via HMA
inside the request); Coop rule webhook arrives ~1-3 s after submission. Waiting for Coop before
publishing would add seconds and, without a "no match" callback, an arbitrary timeout.

### 3.2 [glue] Outbox for app -> Coop (`src/ts/outbox.js`, ~70 LOC)
Uploads must not fail when Coop is down. SQLite outbox, immediate kick + 2 s poll, backoff
1s/5s/30s/2m/10m, 4xx parked. [gap:coop] No idempotency key on `/items/async`: re-sending an item
id re-runs rules and re-fires actions (webhooks), so the receiving side must be idempotent anyway.

### 3.3 [glue] Media URLs (`src/media.js`, ~55 LOC)
HMAC-signed `/media/<id>.<ext>?exp=&sig=` URLs, 30-day expiry, `MEDIA_BASE_URL` host (see 2.8).
Extension in the path because Coop infers media kind from the URL extension
(`fieldTypeHandlers.ts MEDIA_EXTENSION_TO_KIND`). [pain] Privacy: Coop and every moderator browser
get a bearer URL that bypasses visibility rules for 30 days; Coop stores it in its DB/warehouse.
There is no way for Coop to fetch media with credentials (docs: "Fetches are unauthenticated").
For a deleted photo the URL 404s, and the review console shows a broken image.

### 3.4 [glue] Webhook receiver (`src/server.js` coopWebhook, `src/ts/webhookVerify.js`)
Raw-body route, verify `Coop-Signature` (Node `crypto.verify('sha256', body, {key, padding: PKCS1})`
works; the docs' WebCrypto example also does). 401 on bad signature, 200 on unknown items (Coop
stops retrying 4xx, and we don't want it to retry for an item we deleted), 500 on transient errors.
Three handlers because Coop sends three different payload shapes to three different URLs:
action webhooks (`{item, action, policies, rules, custom, actorEmail, creator, ...}`), the
ignore callback (`{id, typeId, data}`), and appeal decisions (`{appealId, item, appealedBy, appealDecision}`).

### 3.5 [decision] Decision -> app effect mapping, idempotency and ordering (`moderation.js`)
- `custom.effect` dispatch: remove / removeAndBan / hold / approve / suspendUploader.
- Dedupe key: sha256 of the raw body (no event id from Coop), stored in `moderation_events`
  (also the audit trail the debug endpoint and tests read).
- All effects are idempotent state transitions (no-op if already in the target state).
- **Human beats automation**: a webhook without `actorEmail` (rule-triggered) never overrides a
  photo a moderator has already decided (`human_decided_at`). Without this, a late rule "hold" could
  re-quarantine a photo a moderator just approved. Coop gives no ordering/timestamp in the payload.
- Deleted-by-owner photos: every decision is a 200 no-op (logged).
- `hold` only applies to `published` photos; it never resurrects a removed/blocked one.
- Appeals need `actionsTaken` (Coop action ids) and policies from the *original* webhook, so the
  app must persist the last enforcement payload per photo (`photos.last_enforcement`). A photo
  blocked by the app's own HMA check is only appealable once Coop's rule webhook has arrived.

### 3.6 [glue] Uploader notifications
In-app `notifications` table; written by each effect. Coop tells the app *what* happened (action +
policy name + optional decision reason), the wording and delivery are the app's job. Policy names
are moderator-facing; a library would want a user-facing description per policy.

## 4. Testing

### 4.1 [pain][time] Playwright browser without root (~40 min)
`playwright install chromium` worked but the headless shell lacked 17 shared libraries
(`libnspr4`, `libnss3`, `libgbm1`, X libs...) and the box has no fonts (Coop's UI rendered with no
visible text). `--with-deps` needs root. `scripts/install-browser-libs.sh` downloads the Ubuntu debs
with a private apt index, unpacks them under `.cache/root`, writes a `fonts.conf`, and
`playwright.config.js` sets `LD_LIBRARY_PATH`/`FONTCONFIG_FILE`. Not a ROOST issue, but any
library test harness that drives Coop's UI will hit it in CI containers.

### 4.2 [decision] Moderator via Coop's real review console, GraphQL only for test plumbing
Decisions are made by Playwright clicking in http://localhost:3000 (login, queue, decision, policy,
reason, Submit), because that is what moderators actually do and it exercises the ignore/appeal
callback paths end to end. GraphQL (as the admin user) is used only for things a moderator wouldn't
click: `getExistingJobsForItem` to wait until Coop has created the job, and `deleteAllJobsFromQueue`
before each moderator test.

### 4.3 [pain] The review console has no deep link to a specific job
`/dashboard/manual_review/queues/review/:queueId` dequeues "the next job" and locks it to the
reviewer (`QueueOperations.dequeueNextJobWithLock`, lock token = reviewer's user id). A test can't
open "the job for photo X". My first matcher missed (text split across elements), clicked Skip, and
Skip hides that job from this reviewer for a while (Redis per-reviewer skip set), so the next run
couldn't find it. Fix: clear the org's queues before each moderator test, match by item id text,
skip only foreign jobs. When the queue is empty the console silently redirects to the queue list.

### 4.4 [pain] No "nothing happened" signal makes negative assertions slow
"Benign upload stays published" can only be asserted as "no webhook arrived within N seconds".
