# tskit: a drop-in trust & safety SDK on ROOST tools

Status: proposal (Phase 2). Working name `tskit`, packages `@tskit/*` (placeholder; see open questions).

Inputs: two apps built independently and directly against Coop and HMA, with no shared code:

- `examples/forum` (App A): user reporting of posts, comments and users; decisions, appeals, a proactive text rule. 11/11 E2E passing.
- `examples/photos` (App B): pre-publish HMA gate, Coop image rules, quarantine, review, ban-to-bank, strikes, reports, appeals. 11/11 E2E passing.

Each has an `INTEGRATION_LOG.md` (tagged entries, written while building) and a `FINDINGS.md`. Both suites were re-run green by the orchestrating session on 2026-12-08.

## 1. What the two apps tell us

**The integration costs more than the app.** Forum: ~1,300 lines of T&S glue, setup and test helpers for ~400 lines of forum. Photos: ~1,100 of ~1,840 lines. Agent wall-clock was 7–10 h each, mostly spent on discovery rather than on code.

**The two apps independently wrote the same modules:**

| Concern | Forum | Photos | Converged on |
| --- | --- | --- | --- |
| Config provisioning (GraphQL + session login, upsert by name) | `setup-coop.js` 264, `coop-admin.js` 51, `config-spec.js` 85 | `setup-coop.js` 320, `coopGraphql.js` 44 | declarative config + idempotent sync |
| REST client with retryable/permanent error split | `client.js` 65 | `coopClient.js` 64 | same |
| Transactional outbox to Coop (SQLite, backoff, park 4xx) | `outbox.js` 101 | `outbox.js` 69 | same |
| App row → Coop item mapping, globally unique ids | `mapping.js` 53 | in `coopClient.js` | same; both switched to random ids |
| Webhook receiver: raw body, RSA verify, dedupe by body hash, 401/500/200 policy | `webhooks.js` 82 | `webhookVerify.js` + routes ~52 | same |
| Three payload shapes (action / ignore / appeal) → app effects | `moderation.js` 195 | `moderation.js` 276 | normalized event + effect handlers |
| Persist Coop action ids + policies to file appeals later | `moderation_actions` table | `photos.last_enforcement` | library-owned enforcement ledger |
| Appeal ACCEPT → undo the original effect | per-effect reversal | publish on accept | paired inverse effects |
| Reporter/author notifications | in-app table | in-app table | events + optional inbox |
| Test kit: find/lock job, drive console, clear queues | 155 | ~90 | moderator test kit |
| Rootless Chromium (libs + fonts) | `install-browser.sh` | `install-browser-libs.sh` | one bootstrap script |

**Decisions both apps made the same way, without coordinating** (these become library defaults):

- The app stores nothing it can't recompute except what Coop forces it to (action ids for appeals).
- Coop item id = app id, made globally unique (never reuse ids across DB resets: Coop keeps history forever).
- The user is a Coop item of the org's default User type, submitted on signup; content links to it through a `creatorId` RELATED_ITEM field.
- Every create/edit/delete is submitted to `/items/async` through an outbox; reports and appeals too.
- Decisions dispatch on a stable effect name, not a Coop action id. Photos put it in `callbackUrlBody.effect`, which Coop echoes in `custom`. That is better than forum's per-URL routing, because **the signature doesn't cover the URL** (forum §9).
- Effects are idempotent state transitions. Dedupe is a best effort keyed on a body hash.
- A missing signature is a hard failure. Coop sends unsigned requests if signing fails.
- Report payloads are snapshots taken at report time.
- Moderator decisions in tests are made by driving Coop's real console, using GraphQL only to find and lock the job.

**Patterns only one app needed, but which generalize:**

- Photos: a synchronous pre-publish media gate (HMA direct, scoped by `banks=`) with a "fail closed to owner" policy.
- Photos: "human decision wins over automation" ordering, needed because Coop sends no ordering information.
- Photos: signed media URLs reachable from HMA's container.
- Photos: ban-to-bank as a custom action whose webhook calls HMA.
- Forum: report context builders (thread, parent, author history), and "two reporters, one job" resolution.
- Forum: suspension gating. Suspended users can still reach their account and appeals pages.

## 2. Requirements for the library

A developer with an Express app and a running Coop should be able to:

1. Declare entities, policies, enforcement actions, rules, banks and queues in one config file, and run `tskit sync` to provision Coop (and seed HMA banks) idempotently.
2. Mount one middleware that receives every Coop callback, verifies it, dedupes it, normalizes it and calls their effect handlers.
3. Call `ts.submit(ref)`, `ts.report(...)`, `ts.appeal(...)` and `ts.media.check(bytes)` without thinking about payload formats, retries or Coop ids.
4. Drop in report, appeal, notice and status UI that talks to endpoints the middleware mounts, using their existing auth.
5. Write E2E tests that act as a moderator in one line, and check their local setup with `tskit doctor`.

Non-goals for v1: a review UI (Coop's console is the review UI); our own rules engine or classifier; non-Node runtimes; multi-tenant hosting.

## 3. Architecture

```
 app (Express)                                 @tskit                                        ROOST
 ─────────────                                 ──────                                        ─────
 routes ── ts.submit/report/appeal ──▶ core: mapping ─▶ outbox (storage adapter) ──REST──▶ Coop /items/async, /report, /report/appeal
 upload ── ts.media.check(bytes) ────▶ media: HMA gate (own banks only) ────────────HTTP──▶ HMA /m/lookup
                                                                                           │
 effects ◀── handlers ◀── core: normalize ◀ dedupe ◀ verify ◀── express: /tskit/webhook ◀──┘ Coop action / ignore / appeal callbacks
            (remove, restore,         │                                                      (and HMA add-to-bank for "ban" effects)
             suspend, ...)            ├─▶ enforcement ledger (for appeals, reversal, ordering)
                                      └─▶ events: decision.applied, report.resolved, appeal.decided ─▶ inbox ─▶ UI components
 UI components ──fetch──▶ express: /tskit/api/{reports,appeals,me} ──▶ core
 tskit CLI: sync | doctor | webhooks:replay      @tskit/testing: moderator kit, fixtures, browser bootstrap
```

### 3.1 Packages

All TypeScript, ESM, Node ≥ 24, pnpm workspace under `packages/`.

| Package | Contents | Depends on |
| --- | --- | --- |
| `@tskit/core` | config types + `defineConfig`; `createTrustSafety`; entity mapping; Coop REST client; outbox; webhook verify/normalize/dedupe; enforcement ledger; reports/appeals state; event bus; storage adapter interface + `node:sqlite` and memory adapters | none (Node built-ins) |
| `@tskit/media` | HMA client (lookup scoped to configured banks, add-to-bank, index status); `check()` gate; signed media URL helper | core |
| `@tskit/express` | `ts.express()` router: webhook endpoint (raw body), JSON API for components, `requireActive()` middleware, static UI bundle | core, express (peer) |
| `@tskit/ui` | framework-free Web Components (`<ts-report-button>`, `<ts-appeal-form>`, `<ts-moderation-notice>`, `<ts-notifications>`, `<ts-my-reports>`, `<ts-upload-status>`) + SSR HTML helpers | none |
| `@tskit/cli` | `tskit sync` (diff + apply), `tskit doctor`, `tskit webhooks replay` | core, media |
| `@tskit/testing` | `moderator(ts)`: find/lock/decide jobs (GraphQL and UI-driving variants); `waitForJob`, `waitForBankIndex`, `resetQueues`; synthetic image fixtures; `install-browser.sh` | core, @playwright/test (peer) |

### 3.2 Config (`tskit.config.js`)

One file, shared by the CLI (`sync`) and the runtime. Everything is keyed by a stable app-side key; Coop ids are resolved by `sync` and stored in a state file (`.tskit/state.json`, gitignored per environment).

```js
import { defineConfig } from '@tskit/core';

export default defineConfig({
  coop: { url: env.COOP_URL, apiKey: env.COOP_API_KEY },
  hma: { url: env.HMA_URL },                       // only needed for media gate / banks
  webhookUrl: `${env.APP_URL}/tskit/webhook`,      // one URL for every callback

  entities: {
    user: { kind: 'user', fields: { username: 'string', joinedAt: 'datetime' },
            roles: { displayName: 'username', createdAt: 'joinedAt' } },
    post: { kind: 'content', fields: { title: 'string', body: 'string', author: 'ref:user',
            createdAt: 'datetime', deleted: 'boolean' },
            roles: { displayName: 'title', creatorId: 'author', createdAt: 'createdAt', isDeleted: 'deleted' } },
    photo: { kind: 'content', fields: { image: 'image', caption: 'string', owner: 'ref:user', uploadedAt: 'datetime' },
             roles: { creatorId: 'owner', createdAt: 'uploadedAt', displayName: 'caption' } },
  },

  policies: {                                      // = report reasons; userText is shown to end users
    spam: { name: 'Spam', type: 'SPAM', text: '…', userText: 'Spam or scams' },
  },

  actions: {                                       // effect name → Coop custom action
    remove:  { name: 'Remove content', on: ['post', 'photo'], strikes: true, undo: 'restore' },
    suspend: { name: 'Suspend user',   on: ['user'],          undo: 'unsuspend' },
    hold:    { name: 'Hold for review', on: ['photo'], review: true },        // also enqueues to review
    ban:     { name: 'Remove and ban image', on: ['photo'], strikes: true, bank: 'knownBad', then: 'remove', undo: 'restore' },
  },

  banks:  { knownBad: { name: 'Known bad' }, needsReview: { name: 'Needs review' } },
  rules:  [
    { name: 'Known-bad image', when: { field: 'photo.image', matchesBank: 'knownBad' }, do: ['remove'], policy: 'spam' },
    { name: 'Scam phrase', when: { field: ['post.body'], containsAny: ['free-crypto-giveaway'] }, do: ['remove'], policy: 'spam' },
  ],
  queues: { reports: { default: true }, appeals: { appeals: true, default: true } },
  strikes: [{ threshold: 3, do: ['suspend'] }],
  appeals: { enabled: true },
  media: { gate: { block: ['knownBad'], hold: ['needsReview'], onError: 'hold' } },
});
```

`sync` maps this onto Coop GraphQL (item types, `updateUserItemType`, policies, actions with `callbackUrl = webhookUrl` and `callbackUrlBody = { tskit: { effect } }`, banks, rules in Coop's condition JSON, queues in an order that makes the right ones default, appeal settings, ignore callback, strike thresholds). It then seeds banks in HMA and writes ids plus the webhook public key into the state file. It prints a diff first, and `--yes` applies it.

### 3.3 Server API (`@tskit/core`)

```ts
const ts = createTrustSafety({
  config, storage: sqliteStorage(db),               // library-owned tables, see 3.6
  effects: {                                        // app-owned state changes; must be idempotent
    remove:    async ({ ref }) => db.hide(ref.id),
    restore:   async ({ ref }) => db.unhide(ref.id),
    suspend:   async ({ ref }) => db.suspend(ref.id),
    unsuspend: async ({ ref }) => db.unsuspend(ref.id),
    hold:      async ({ ref }) => db.setStatus(ref.id, 'held'),
  },
  load: {                                           // how to turn a ref into entity data (for submit/report/context)
    post: (id) => db.getPost(id), photo: (id) => db.getPhoto(id), user: (id) => db.getUser(id),
  },
  mediaUrl: (ref, field) => signer.url(ref.id),     // URLs Coop/HMA/moderators fetch
});

ts.ref('post', id)                                  // typed entity reference
await ts.submit(ts.ref('post', id))                 // create/edit/delete → outbox → /items/async
await ts.report({ reporter: ts.ref('user', uid), target: ts.ref('comment', cid), policy: 'spam', details,
                  context: 'auto' })                // thread/parent/author history from entity roles
await ts.appeal({ user: ts.ref('user', uid), enforcementId, reason })   // ids/policies come from the ledger
await ts.media.check({ bytes })                     // → { verdict: 'allow'|'hold'|'block', banks: [...] }
ts.status(ref)                                      // { state, enforcements, appealable }
ts.isActive(userRef)                                // false while suspended
ts.on('decision.applied' | 'report.resolved' | 'appeal.decided' | 'webhook.rejected', handler)
ts.inbox(userRef).list()                            // built-in notifications (optional)
```

Defaults the two apps had to hand-roll:

- **Ids.** `ts.ref` namespaces Coop item ids with an optional `idPrefix` (e.g. `dev-<random>`), so resetting a dev DB never inherits old Coop history.
- **Outbox.** Delivery is transactional when the storage adapter shares the app's DB. Backoff runs 1s, 5s, 30s, 2m and 10m. Retryable errors are 429, 5xx and network failures; other 4xx responses are parked with the error visible to `tskit doctor`.
- **Report context.** It comes from roles: `threadId` gives the thread, `parentId` gives the parent, and `creatorId` gives the author's recent items, only for CONTENT kinds because Coop drops others.
- **Strike-triggered actions.** These name the content item, not the user, so the effect's `ref` is resolved from `creator` when the action is configured `on: ['user']`.

### 3.4 Webhooks: one endpoint, one event shape

`app.use(ts.express())` mounts `POST /tskit/webhook` (raw body, before any body parser). Pipeline:

1. **Verify.** RSA-SHA256 over the raw body using the key from the state file. A missing or invalid signature returns 401.
2. **Classify by body shape, never by URL.** Action bodies carry `action`, ignore bodies carry `{id, typeId, data}`, appeal bodies carry `appealDecision`.
3. **Normalize** into one `ModerationEvent`:
   ```ts
   { id, kind: 'action'|'dismiss'|'appeal', effect?: string, ref: EntityRef, creator?: EntityRef,
     by: 'moderator'|'rule'|'strikes', actor?: string, policies: PolicyRef[], reason?: string,
     reports?: { reporter: EntityRef, reason }[], appeal?: { id, decision: 'accept'|'reject' },
     receivedAt, raw }
   ```
   The `id` is a hash of the body plus a received-time bucket, because Coop sends no delivery id.
4. **Dedupe** within a window. Effects must be idempotent anyway.
5. **Ordering guard.** An event with `by: 'rule'` never overrides a moderator decision recorded later in the ledger for the same item. Ledger state machine: `published | held | removed | blocked | deleted`.
6. **Dispatch.**
   - Call `effects[effect]`. A `then` chain runs `ban → bank image in HMA → remove`.
   - Write the ledger.
   - On appeal accept, call the configured `undo` effect for each enforcement under appeal.
   - On dismiss, resolve open reports for the item.
   - Emit events, write inbox notifications to the reporters and the author, using the policy's `userText`.
7. **Respond.** 200 on applied, no-op or unknown item (Coop never retries 4xx, and a deleted item is final). 500 on handler error, so Coop's short retry gets a chance.

### 3.5 Client components (`@tskit/ui`)

Both example apps are server-rendered without React. I chose Web Components plus SSR HTML helpers: they work in any stack, including inside React, and need no build step. React wrappers are a thin follow-up (see open questions).

| Component | Talks to | Replaces |
| --- | --- | --- |
| `<ts-report-button target="post:p_1">` + dialog | `POST /tskit/api/reports`; reasons from config `policies[].userText` | forum report form, photos report form |
| `<ts-moderation-notice target=…>` | `GET /tskit/api/status/:ref` | "removed / only you can see this / blocked" placeholders |
| `<ts-appeal-form enforcement=…>` | `POST /tskit/api/appeals` | forum `/appeals`, photos appeal form |
| `<ts-my-reports>` | `GET /tskit/api/me/reports` | forum "my reports" |
| `<ts-notifications>` | `GET /tskit/api/me/notifications` | both apps' notification lists |
| `<ts-upload-status target=…>` | `GET /tskit/api/status/:ref` | photos status labels |
| `<ts-suspended-banner>` | `GET /tskit/api/me` | forum suspended gating UI |

Identity works like Clerk's "bring your own auth" mode: the middleware takes `getUser: (req) => ({ id })`, and every `/tskit/api` route authorizes against it. A user may report anything they can see, and may appeal only their own enforcements. `ts.requireActive()` blocks suspended users everywhere except the appeal and account routes, which are configurable.

### 3.6 Storage

The library owns its tables through an adapter interface:

- `tskit_outbox`
- `tskit_webhook_events` (audit plus dedupe)
- `tskit_enforcements` (ledger: ref, effect, Coop action id, policies, by, at, reversedAt)
- `tskit_reports`
- `tskit_appeals`
- `tskit_notifications`

The prototype ships `node:sqlite` and in-memory adapters, and Postgres is the obvious next one. Apps keep their own domain state; the library never writes app tables, only calls effects.

### 3.7 Local dev and testing

- **`tskit doctor`** checks:
  - Coop and HMA are reachable, and the API key works.
  - The state file matches Coop: no drift, default queues exist, the ignore and appeal callbacks are set, and the signing key is current.
  - The webhook URL is reachable from where Coop runs, using a dry-run signed ping to the local server.
  - Media URLs are fetchable from HMA's container. This is the silent failure that cost photos 30 minutes.
  - No outbox items are parked.
- **`@tskit/testing`**:
  - `moderator.decide(ref, effect | 'dismiss', { policy, reason })`. It finds the job with `getExistingJobsForItem`, locks it, and submits through GraphQL by default or through the UI (`{ via: 'console', page }`).
  - `moderator.decideAppeal(...)`, `waitForJob(ref)`, `waitForBankIndex(bank, bytes)`, `resetQueues()`.
  - Image fixtures: generated base, altered copies, unrelated image.
  - `install-browser.sh`: rootless Chromium libraries and fonts.
- **`tskit webhooks replay <eventId>`** re-posts a stored, signed webhook body to the app, a stand-in until Coop can redeliver.

## 4. Mapping onto ROOST APIs

| Library feature | ROOST API used | Notes |
| --- | --- | --- |
| `submit` | Coop `POST /api/v1/items/async` | delete = resubmit with `isDeleted` role (no withdraw API) |
| `report` | Coop `POST /api/v1/report` | no idempotency key; outbox may duplicate on timeout |
| `appeal` | Coop `POST /api/v1/report/appeal` | `actionsTaken` and `violatingPolicies` from the ledger |
| webhooks | Coop action callbacks, `ignoreCallbackUrl`, appeal callback | all three pointed at one URL; dispatch by body |
| `media.check` | HMA `POST /m/lookup` with `banks=` | direct: Coop has no sync image path (G2) |
| `ban` effect | HMA `POST /c/bank/{hmaName}/content` | Coop has no add-to-bank (G3) |
| `sync` | Coop GraphQL (session login): `createContentItemType`, `updateUserItemType`, `addPolicies`, `createAction`/`updateAction`, `createHashBank`, `createContentRule`, `createManualReviewQueue`, `updateAppealSettings`, `updateHasAppealsEnabled`, `updateIgnoreCallbackUrl`, `setAllUserStrikeThresholds`, `myOrg { publicSigningKey }` | needs an admin password (C2) |
| test kit | Coop GraphQL `getExistingJobsForItem`, `dequeueManualReviewJob`, `submitManualReviewDecision`, `deleteAllJobsFromQueue` | |
| classification | Coop signals in rules (text, HMA PDQ; OpenAI/Google with keys) | no self-hosted HTTP classifier (G1) |
| Osprey | not used in v1 | see 4.1 |

### 4.1 Osprey

Both agents evaluated Osprey and declined it. It's a Kafka/Druid stream rules engine (~10 containers) with Python UDFs and no Coop hand-off, and these apps' needs are per-item. Where it would earn its place is behavioural signals: velocity, new-account bursts, label history. The library's place for it is an optional event sink, `events: ospreySink({ kafka })`, publishing `user.signup`, `content.created` and `report.created`. The missing piece is on the ROOST side: an Osprey output sink that calls Coop. Not in v1.

## 5. Gaps in the ROOST tools

These were found independently by both apps unless marked. Ranked by how much they limit the library. Evidence is in the two `FINDINGS.md` files (forum `C*`, photos `G*`).

| # | Tool | Gap | Library workaround | Proper fix (upstream) |
| --- | --- | --- | --- | --- |
| R1 | Coop | **Webhook delivery isn't durable.** At most 5 in-process retries ≤500 ms apart (`ActionPublisher.ts:234`); 4xx never retried; ignore callback sent once; no delivery log or redelivery; no API-key-readable decision history. Both apps lost decisions when down briefly. | Can't be worked around: replay only covers deliveries that arrived. Document; `doctor` warns. | Durable queue with backoff over hours, delivery log, redeliver API, `GET /decisions?since=` for reconciliation |
| R2 | Coop | **Config and the signing key need a human session.** GraphQL only; the API key is rejected | `sync` takes an admin email and password from env | Service tokens or API-key scopes for config; REST endpoint for the public key |
| R3 | Coop | **Webhook semantics:** no delivery or decision id, no timestamp in the signature, signature doesn't cover the URL, unsigned if signing fails, three payload shapes, related-item actions lose policy and reason, appeal callback lacks reason, ignore callback lacks reporters | normalize, hash-dedupe, ordering guard, reject unsigned | Versioned single event envelope with `eventId`, `decisionId`, `timestamp`, signed `t=` scheme |
| R4 | Coop | No pluggable image classifier: `CUSTOM` signal is a stub (`CustomSignal.ts`) | none (rely on HMA + rules + review) | HTTP custom signal (URL, auth header, score/label response) |
| R5 | Coop | No synchronous image path (sync endpoint doesn't hash; async has no completion event) | direct HMA gate | sync hashing, or an "evaluation complete" callback |
| R6 | Coop | No add-to-bank from a decision | `ban` effect calls HMA | built-in "add to bank" action type |
| R7 | Coop | No idempotency key on `/report` or `/items/async`; 201 before enqueue, enqueue errors swallowed (forum) | outbox; `doctor` checks queues exist | `Idempotency-Key`; enqueue before 2xx |
| R8 | Coop | No withdraw/delete; no deep link or "job for item" in the console; first queue silently becomes default; default User type lacks display role | resubmit with `isDeleted`; test kit locks by item; `sync` creates queues in order and sets user roles | `DELETE /items/:id` closes jobs; job-by-item URL; explicit default flag |
| R9 | HMA | No auth; lookups unscoped unless `banks=` given (Coop's own matcher queries all banks) | always pass `banks=` | auth + tenant scoping (or only reach HMA through Coop) |
| R10 | HMA | Bank additions take up to ~3 min to match; no forced rebuild; Docker HMA can't fetch `localhost` media | `waitForBankIndex`; `doctor` media check; `mediaBaseUrl` | index refresh endpoint / incremental index |
| R11 | Coop docs | 201 vs 204 for report; `t=,v1=` signature format that isn't sent; retries overstated; `data.images` vs any IMAGE field; no docs for field roles, rule JSON, GraphQL config | n/a | doc fixes |

I recommend R1–R3 as upstream Coop issues first: they are what makes a "drop-in" library possible rather than heroic. Draft issue texts can be prepared for mark to file (agents don't file issues).

## 6. Migration of the example apps

Both apps move to `examples/*` workspaces depending on `@tskit/*` via `workspace:*`. Their E2E suites stay as the acceptance test: the same scenarios must pass through the library. Test helpers move to `@tskit/testing`.

**Forum.** Removed:

- `scripts/setup-coop.js`, `scripts/coop-admin.js` and `src/coop/*` (outbox, client, mapping, submissions, webhooks).
- Most of `moderation.js`, and the T&S tables in `db.js`.
- Report, appeal and notification views.

Kept:

- `tskit.config.js`, which is what `config-spec.js` was.
- Effect handlers: hide/unhide, suspend/unsuspend, warn.
- `ts.submit` calls on create, edit and delete.
- `<ts-report-button>`, `<ts-appeal-form>`, `<ts-notifications>` and `<ts-my-reports>` in templates.

Expected: roughly 1,300 → under 250 lines of T&S code.

**Photos.** Removed:

- `setup-coop.js`, `coopGraphql.js`, `coopClient.js`, `outbox.js`, `hma.js` and `webhookVerify.js`.
- Most of `moderation.js`.

Kept:

- The upload route, which calls `ts.media.check` and maps the verdict to status.
- Effects: remove, restore, hold, approve and suspend. `ban` is library-built-in via `bank:`.
- The `mediaUrl` signer, which is app-specific because media storage is the app's. The library ships a default HMAC signer.

Expected: roughly 1,100 → under 250 lines.

**Done means:**

- both suites pass unchanged in intent, with the library doing the T&S work;
- a short quickstart takes a new Express app to "report → decide → effect" with `tskit sync` + 3 code changes;
- unit tests in `packages/*` cover verify/normalize/dedupe/ordering, outbox backoff, config → GraphQL mapping and the ledger.

## 7. Decisions made (recorded, not asked)

| Decision | Why |
| --- | --- |
| Node/TypeScript, ESM, Express adapter first | both apps are Express; Coop is Node; easiest to validate |
| Library talks to HMA directly for gate and ban, scoped by bank names learned from Coop | Coop has neither path (R5, R6); keeps banks Coop-owned and visible in Coop's rule builder |
| One webhook URL; dispatch on body shape + `callbackUrlBody.tskit.effect` | signature doesn't cover the URL (R3); one thing for the developer to expose |
| Library-owned storage via adapters (sqlite + memory now) | ledger is required for appeals and ordering; both apps built the same tables |
| Web Components + SSR helpers for UI | both apps are server-rendered; works inside React too |
| Config as code with `sync` diff/apply and a per-environment state file | both apps converged on it; ids differ per environment |
| Coop stays unmodified; gaps become documented workarounds + upstream proposals | task constraint; pending mark's answer |
| Osprey out of v1, optional event sink later | per-item needs; heavy runtime; no Coop hand-off |
| No classifier faked; classification = Coop signals available to the org | per task; R4 |
| Test kit decides through GraphQL by default, console driving optional | fast and deterministic; console driving is kept in the example suites to prove the real path |

## 8. Open questions for mark

1. **Coop changes in Phase 3.** Should Phase 3 stay library-only, with workarounds plus drafted upstream issues for R1–R3? Or may I prototype Coop patches on a local branch, not pushed, so the library can show durable delivery, a single signed event envelope and API-key config? Recommendation: library-only, with drafted issues, plus optionally one local Coop branch for R1, the gap no library can work around.
2. **UI technology.** Web Components plus SSR helpers (my default), or React-first components the way Clerk does it? Recommendation: Web Components now, React wrappers later.
3. **Name and positioning.** Should this be ROOST-branded (e.g. `@roostorg/trust-safety`) or a neutral community project? This only matters when publishing, so `@tskit/*` stays a placeholder until then.
