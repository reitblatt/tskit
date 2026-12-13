# tskit: a drop-in trust & safety SDK on ROOST tools

Status: accepted for Phase 3 (decisions in section 8). Working name `tskit`, packages `@tskit/*` (placeholder).

Inputs: two apps built independently and directly against Coop and HMA, with no shared code:

- Forum (App A): user reporting of posts, comments and users; decisions, appeals, a proactive text rule. 11/11 E2E passing.
- Photos (App B): pre-publish HMA gate, Coop image rules, quarantine, review, ban-to-bank, strikes, reports, appeals. 11/11 E2E passing.

Each has an integration log (tagged entries, written while building) and a findings summary in `findings/`. Both suites were re-run green by the orchestrating session on 2026-12-08.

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
- Every create/edit/delete is submitted to `/items/async` through an outbox; reports and appeals too. (The library instead syncs items from the app's own queue or a built-in fallback: design-storage.md §3.)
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
3. Call `ts.syncItem(ref)` (or `ts.enqueueSync(ref, { tx })`), `ts.report(...)`, `ts.appeal(...)` and `ts.media.check(bytes)` without thinking about payload formats, retries or Coop ids.
4. Drop in report, appeal, notice and status UI that talks to endpoints the middleware mounts, using their existing auth.
5. Write E2E tests that act as a moderator in one line, and check their local setup with `tskit doctor`.

Non-goals for v1: a review UI (Coop's console is the review UI); our own rules engine or classifier; non-Node runtimes; multi-tenant hosting.

## 3. Architecture

```
 app (Express)                                 @tskit                                        ROOST
 ─────────────                                 ──────                                        ─────
 routes ── ts.syncItem/report/appeal ─▶ core: mapping ─▶ delivery (app queue or poller) ─REST─▶ Coop /items/async, /report, /report/appeal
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
| `@tskit/core` | config types + `defineConfig`; `createTrustSafety`; entity mapping; Coop REST client; item sync and delivery of reports and appeals; webhook verify/normalize/dedupe; enforcement ledger; reports/appeals state; event bus; storage adapter interface + `node:sqlite` and memory adapters | none (Node built-ins) |
| `@tskit/media` | HMA client (lookup scoped to configured banks, add-to-bank, index status); `check()` gate; signed media URL helper | core |
| `@tskit/express` | `tskitRouter(ts, { getUser })`: webhook endpoint (raw body), JSON API for components, static UI bundle; `requireActive(ts, …)` middleware | core, ui, express (peer) |
| `@tskit/nestjs` | `TskitModule.forRoot`/`forRootAsync({ trustSafety, getUser })`: the same routes as a global Nest module on the Express platform, on `createFetchHandler` and `createUiServer`; `RequireActiveInterceptor`, `RequireActiveGuard`, `@AllowSuspended()` | core, ui, @nestjs/common (peer), @nestjs/core (peer), @nestjs/platform-express (peer), express (peer) |
| `@tskit/ui` | framework-free Web Components (`<ts-report-button>`, `<ts-appeal-form>`, `<ts-moderation-notice>`, `<ts-notifications>`, `<ts-my-reports>`, `<ts-upload-status>`) + SSR HTML helpers | none |
| `@tskit/cli` | `tskit sync` (diff + apply), `tskit doctor`, `tskit webhooks replay` | core, media |
| `@tskit/testing` | `Moderator` (`Moderator.fromConfig('tskit.config.js')`): find/lock/decide jobs (GraphQL and UI-driving variants); `waitForJob`, `waitForBankIndex`, `resetQueues`; synthetic image fixtures; `browserEnv()` + `tskit-install-browser` | core, media, @playwright/test (peer) |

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
  media: { gate: { block: ['knownBad'], hold: ['needsReview'], onError: 'hold' } }, // onError: HMA down or failing; media with no usable hash (HMA 400 "invalid signal") is allowed
});
```

`sync` maps this onto Coop GraphQL (item types, `updateUserItemType`, policies, actions with `callbackUrl = webhookUrl` and `callbackUrlBody = { tskit: { effect } }`, banks, rules in Coop's condition JSON, queues in an order that makes the right ones default, appeal settings, ignore callback, strike thresholds). It then seeds banks in HMA and writes ids plus the webhook public key into the state file. It prints a diff first, and `--yes` applies it.

### 3.3 Server API (`@tskit/core`)

```ts
const ts = createTrustSafety({
  config, storage: kyselyStorage(db),               // library-owned tables, see design-storage.md §2
  effects: {                                        // app-owned state changes; must be idempotent
    remove:    async ({ ref }) => db.hide(ref.id),
    restore:   async ({ ref }) => db.unhide(ref.id),
    suspend:   async ({ ref }) => db.suspend(ref.id),
    unsuspend: async ({ ref }) => db.unsuspend(ref.id),
    hold:      async ({ ref }) => db.setStatus(ref.id, 'held'),
  },
  load: {                                           // how to turn a ref into entity data (for item sync/report/context)
    post: (id) => db.getPost(id), photo: (id) => db.getPhoto(id), user: (id) => db.getUser(id),
  },
  relations: { thread: (postRef) => [...], byCreator: (userRef) => [...] },   // report context
  describe: { user: (u) => '@' + u.username },      // display names in notifications
  canReport: ({ reporter, target, data }) => …,     // required: only what the reporter can see
  canView: ({ viewer, target, data }) => …,         // optional: who besides the owner sees an item's state
  mediaUrl: (ref, field) => signer.url(ref.id),     // URLs Coop/HMA/moderators fetch
  media: hmaMedia({ read: (ref) => bytesOf(ref) }), // @tskit/media plugin → ts.media
});

ts.ref('post', id)                                  // typed entity reference
await ts.enqueueSync(ts.ref('post', id), { tx })    // create/edit/delete → /items/async, or ts.syncItem(ref) from the app's queue; see design-storage.md §3
await ts.report({ reporter: ts.ref('user', uid), target: ts.ref('comment', cid), policy: 'spam', details,
                  context: 'auto' })                // thread/parent/author history from entity roles
await ts.appeal({ user: ts.ref('user', uid), enforcementId, reason })   // ids/policies come from the ledger
await ts.media.check({ bytes, ref? })               // → { verdict: 'allow'|'hold'|'block', banks: [...] }; with a ref, a hold/block is
                                                    //   recorded against the item's owner and they are notified
await ts.recordEnforcement({ ref, effect, state, by, notice })   // a decision made outside Coop (what the gate uses)
ts.status(ref)                                      // { ref, state, enforcements }
ts.me(userRef)                                      // { active, suspension, unread } for the UI
ts.isActive(userRef)                                // false while suspended
ts.on('decision.applied' | 'report.resolved' | 'appeal.decided' | 'webhook.rejected' | 'webhook.refused', handler)
ts.inbox(userRef).list()                            // built-in notifications (optional)
await ts.prune()                                    // drop old stored webhooks (also hourly)
```

Defaults the two apps had to hand-roll:

- **Ids.** `ts.ref` namespaces Coop item ids with an optional `idPrefix` (e.g. `dev-<random>`), so resetting a dev DB never inherits old Coop history.
- **Delivery.** Items reach Coop through `ts.syncItem(ref)` from the app's queue, or `ts.enqueueSync(ref, { tx })` and the poller; reports and appeals through the poller. Backoff runs 1s, 5s, 30s, 2m and 10m, then repeats 10m. Payloads Coop will never accept are parked; everything else retries (design-storage.md §3.1), with errors visible to `tskit doctor`.
- **Report context.** It comes from roles: `threadId` gives the thread, `parentId` gives the parent, and `creatorId` gives the author's recent items, only for CONTENT kinds because Coop drops others.
- **Strike-triggered actions.** These name the content item, not the user, so the effect's `ref` is resolved from `creator` when the action is configured `on: ['user']`. An action with `target: 'creator'` (e.g. "Suspend uploader" offered on photo jobs) always acts on the content's creator.
- **Deleted items.** A decision on an item whose `isDeleted` role is set is applied and recorded like any other (it can still count against the author), unless the entity says `whenDeleted: 'ignore'`.

### 3.4 Webhooks: one endpoint, one event shape

`app.use(tskitRouter(ts, { getUser }))` mounts `POST /tskit/webhook` (raw body, before any body parser). Pipeline:

1. **Verify.** RSA-SHA256 over the raw body using the key from the state file. A missing or invalid signature returns 401.
2. **Classify by body shape, never by URL.** Action bodies carry `action`, ignore bodies carry `{id, typeId, data}`, appeal bodies carry `appealDecision`.
3. **Normalize** into one `ModerationEvent`:
   ```ts
   { id, kind: 'action'|'dismiss'|'appeal', effect?: string, ref: EntityRef, creator?: EntityRef,
     by: 'moderator'|'rule'|'strikes', actor?: string, policies: PolicyRef[], reason?: string,
     reports?: { reporter: EntityRef, reason }[], appeal?: { id, decision: 'accept'|'reject' },
     receivedAt, raw }
   ```
   The `id` is the `Coop-Delivery-Id` header when Coop sends one (the durable-delivery prototype does), else the body hash plus the receive time.
4. **Dedupe and replay.** Coop's signature covers neither a timestamp nor the delivery id, so a stored body verifies forever (R3). There is no time window:
   - With `Coop-Delivery-Id`, a delivery already processed successfully with the same body is answered `duplicate: true`. A failed one is processed again on retry. The header isn't signed, so a different body under a used id is processed on its own (and logged), never answered as a duplicate.
   - Copies of one body are processed one at a time. A concurrent copy with the same delivery id (or both without one) waits for the first and gets its answer, so a duplicate of a delivery that fails also fails and is retried. A copy under another delivery id waits for the first, then is judged by the ledger.
   - Action bodies: a byte-identical body is the same decision. While its enforcement is active, it is a duplicate. Once that enforcement has been reversed (accepted appeal, dismiss, a later decision):
     - A rule's body (`by: 'rule'`: its `rules` array names the rules that fired) is refused unless the item was submitted to Coop again since the reversal: rules fire once per submitted version, so a replayed rule removal can't undo an accepted appeal, however late.
     - Any other body is applied again: a moderator's (it carries `actorEmail`), a REST `/actions` call made with an API key (no `actorEmail`, `submitAction.ts`), and a strike threshold's (`userStrikeService.ts` publishes with no actor, no rules and no policies). Coop's payloads can't tell the last two apart, so both are `by: 'strikes'`. Coop's body has no job or decision id, so making the same decision on an unchanged item again (remove, appeal accepted, new report, remove) sends a byte-identical body, and refusing it would leave Coop and the app disagreeing. A strike threshold's body carries the growing `userStrikeCount`, so it rarely repeats byte for byte. The cost: a replayed body of these kinds re-applies a decision that was reversed since. Signed bodies stay replayable for as long as they are stored (`retention`, 7 days) and for as long as whoever captured one keeps it; only Coop's delivery ids or signed timestamps close this (R3).
   - Appeal bodies are idempotent through the ledger: a decided appeal stays decided.
   - Ignore bodies are processed every time. Two jobs on an unchanged item produce byte-identical bodies, and each must resolve its own reports. Coop's Ignore body carries the item data the job was about, as Coop stored it. Item syncs send every value in the form Coop stores it (Coop's field coercion, `fieldTypeHandlers.ts`: datetimes as `toISOString()` with no offset meaning UTC, numbers from numeric strings, Coop's boolean-like strings (other strings are sent unchanged for Coop to reject), numeric ids as strings, trimmed emails and IPs, blank optional values as missing), so the two can be compared. Every schema field is compared, a field missing on one side included; datetimes as instants; media by URL without its query, since Coop returns media as `{ url, hashes, matchedBanks }` and media URLs are re-signed, while `url` fields keep theirs. The `isDeleted` role field is left out: the owner deleting the item doesn't change what the moderator judged. Which versions count as newer, and what an Ignore that isn't about the latest version lifts and resolves, is specified in [design-storage.md §8](design-storage.md#8-r3-without-the-outbox): one recorded version per item, with documented degradations. A stale Ignore lifts and resolves only what predates the latest version sent. No moderator dismiss is recorded (rules on the current version still act), and the body is reported as refused. A replay on an unchanged item can still resolve open reports and lift holds; closing that needs a signed timestamp from Coop (R3). Stored bodies and signatures are pruned after 7 days (`retention`) to limit what can be replayed.
   - A refused body (a reversed rule decision, a rule hit a moderator decision stands against) is still answered 200, and emits `webhook.refused` and a log warning, so operators can see it. So does an Ignore for an older version, which is only partly applied; it is reported once its writes succeed, so a retried attempt doesn't report it twice.
5. **Ordering guard.** Coop sends no timestamps, so "newer" is judged against the item's versions: the library records the last version it sent per item ([design-storage.md §8](design-storage.md#8-r3-without-the-outbox)) and when each decision was recorded (a monotonic sequence). An event with `by: 'rule'` is ignored while an active (not reversed) moderator decision on the item, including a dismiss, is newer than the item's latest version Coop may have (recorded before each send, since Coop's rules can call back before `/items/async` answers): the rule hit is about a version a moderator has already ruled on. A rule hit after the item was submitted again (an edit) applies. A rule hit about an older version that arrives after a newer one was sent can't be told apart and applies; rules fire within seconds of a submission, so the window is small. Ledger state machine: `published | held | removed | blocked | deleted`.
6. **Dispatch.**
   - Call `effects[effect]`. A `then` chain runs `ban → bank image in HMA → remove`; the ledger keeps the HMA content id.
   - Write the ledger.
   - On appeal accept, call the configured `undo` effect for each enforcement under appeal, take banked media out of the bank again, and lift gate decisions on the item.
   - On dismiss, resolve open reports for the item, lift holds (review actions and gate holds, running their `undo` or `media.gate.release`) and tell the owner (`messages.released`). A gate block is a known-bad match, not a hold, and stays.
   - A moderator decision on an item supersedes its provisional holds (gate decisions and `review` actions), so an accepted appeal later leaves it published.
   - An action for users (`on: ['user']` or `target: 'creator'`) on a content item acts on Coop's `creator`, else the item's `creatorId` owner, never on the content itself. With neither it is ignored.
   - An automated decision on an item the gate already held or blocked is recorded, but doesn't notify the owner a second time.
   - Emit events, write inbox notifications to the reporters and the author, using the policy's `userText`.
7. **Respond.** 200 on applied, no-op or unknown item (Coop never retries 4xx, and a deleted item is final). 500 on handler error (including `StorageBusyError` from the first ledger write), so Coop retries. A `bank:` action that failed after banking records the HMA content id on the failed delivery, and a retry reuses it instead of banking a second copy: only while no later copy of the body was processed, and never content an accepted appeal or reversal has taken out of the bank since. A crash between banking and recording the id still banks a second copy on retry.

### 3.5 Client components (`@tskit/ui`)

Both example apps are server-rendered without React. I chose Web Components plus SSR HTML helpers: they work in any stack, including inside React, and need no build step. React wrappers are a thin follow-up (see open questions).

| Component | Talks to | Replaces |
| --- | --- | --- |
| `<ts-report-button target="post:p_1">` + dialog | `POST /tskit/api/reports`; reasons from config `policies[].userText` | forum report form, photos report form |
| `<ts-moderation-notice target=…>` | `GET /tskit/api/status/:ref` | "removed / only you can see this / blocked" placeholders |
| `<ts-appeal-form [enforcement=…]>` | `GET /tskit/api/me/enforcements`, `POST /tskit/api/appeals` | forum `/account` + `/appeals`, photos appeal form. Without `enforcement` it lists every decision about the user with an inline appeal form for each appealable one |
| `<ts-my-reports>` | `GET /tskit/api/me/reports` | forum "my reports" |
| `<ts-notifications>` | `GET /tskit/api/me/notifications` | both apps' notification lists |
| `<ts-upload-status target=…>` | `GET /tskit/api/status/:ref` | photos status labels |
| `<ts-suspended-banner>` | `GET /tskit/api/me` | forum suspended gating UI |

Identity works like Clerk's "bring your own auth" mode: the middleware takes `getUser: (req) => ({ id })`, and every `/tskit/api` route except `/config` authorizes against it. A user may report what the app's `canReport` allows (required), and may appeal only their own enforcements. `GET /tskit/api/status/:ref` returns the full status, with reasons, to the item's owner, the bare state to users the app's `canView` allows, and the same 404 as a missing item to other signed-in users (anonymous requests get 401, like every authorized route); the status elements then render nothing. `requireActive(ts, { getUser, except })` blocks suspended users everywhere except the appeal and account routes, which are configurable.

### 3.6 Storage

> Superseded by [Design revision: storage and integration](design-storage.md) (revision 6): async adapters (Kysely first, `node:sqlite` through Kysely); items reach Coop through `ts.syncItem(ref)` called from the app's own queue or outbox, or through the built-in `ts.enqueueSync(ref, { tx })` fallback, instead of a library outbox; reports and appeals carry their own delivery state; notifications go through an app `notify` hook (the inbox is optional); webhook handling is correct across instances. The synchronous contract below describes the prototype.

The library owns its tables through an adapter interface:

- `tskit_outbox`
- `tskit_webhook_events` (audit, `Coop-Delivery-Id` dedupe, `tskit webhooks replay`; pruned after 7 days)
- `tskit_enforcements` (ledger: ref, effect, Coop action id, policies, by, at, reversedAt, the body hashes that applied it, and sequence numbers ordering it against item submissions)
- `tskit_reports`
- `tskit_appeals`
- `tskit_notifications`

The prototype's storage, as below, is replaced by the async storage of design-storage.md §2–§3. The prototype ships `node:sqlite` and in-memory adapters, and Postgres is the obvious next one. The interface is synchronous (`insert/update/get/find/deleteBefore/transaction`), so a library write can join a transaction the app already has open on the same `node:sqlite` connection. The contract:

- `ts.submit()` is synchronous and is the one call meant to write into the app's transaction: inside `BEGIN … COMMIT` its outbox row commits or rolls back with the app's own write. Every failure (unknown entity, item that doesn't load, unmappable field, storage error) throws from `submit()` itself, so it rolls the transaction back instead of leaving a rejected promise. It needs `data` or a synchronous loader; an async loader is refused with an error.
- The outbox reads rows, and marks them delivered, only while no app transaction is open (`storage.busy()`). A row is therefore sent after the transaction commits, whether or not the caller awaited anything, and never sent if it rolls back.
- Every other library write (webhook ledger, effects, notifications, reports, appeals, outbox bookkeeping) waits for the app's transaction to end and runs in a transaction of its own, so it can't join an unrelated transaction an app holds across an `await` and roll back with it after Coop got a 200. `busy()` is checked again in the same tick as the read or write (`whenIdleThen`), so a transaction the app opens just as the wait ends is waited for too. A write gives up after 5 s (`busyTimeoutMs`, a positive number of ms; one deadline for the whole wait however many transactions the app opens in turn) with `StorageBusyError` (a webhook then answers 500 and is retried): keep app transactions synchronous, and call `ts.report()`/`ts.appeal()` outside them. Recording an outbox send's outcome never gives up: the request already reached Coop, so it keeps waiting (logging a warning every `busyTimeoutMs`) rather than leave the row to be sent again.

A Postgres adapter needs an async variant of the interface. Apps keep their own domain state; the library never writes app tables, only calls effects.

### 3.7 Local dev and testing

- **`tskit doctor`** checks:
  - Coop and HMA are reachable, and the API key works.
  - The state file matches Coop: no drift, default queues exist, the ignore and appeal callbacks are set, and the signing key is current.
  - The webhook endpoint is up and rejects unsigned requests, from the host doctor runs on. Doctor can't sign a request as Coop, so it can't prove Coop reaches the URL by sending one. With `--db` it reports the newest delivery from Coop that the app stored, which proves it did; without one it says it couldn't check. `tskit webhooks replay` copies are signed too but carry no `Coop-Delivery-Id`, so a delivery with one is Coop's. Without delivery ids it takes a body's first stored arrival, which misreports a replay as Coop's once pruning removed the original. It warns when `webhookUrl` is `localhost` and Coop runs elsewhere.
  - Media URLs are fetchable from HMA's container: it asks HMA to hash a media URL (`GET /h/hash?url=`), so HMA fetches it from where it runs. The URL is `--media-url`; tskit stores no item data, so the database can't supply one. This is the silent failure that cost photos 30 minutes.
  - With `--db`: no item sync is rejected or failing (`tskit_items.rejected_at`, `last_error`), no report or appeal is failed or backing off, and no stored webhook delivery failed in the app (design-storage.md §3).
- **`@tskit/testing`**:
  - `moderator.decide(ref, effect | 'dismiss', { policy, reason })`. It finds the job with `getExistingJobsForItem`, locks it, and submits through GraphQL by default or through the UI (`{ via: 'console', page }`).
  - `moderator.decideAppeal(...)`, `waitForJob(ref)`, `waitForBankIndex(bank, bytes)`, `resetQueues()`.
  - Image fixtures: generated base, altered copies, unrelated image.
  - `install-browser.sh`: rootless Chromium libraries and fonts.
- **`tskit webhooks replay <eventId>`** re-posts a stored, signed webhook body to the app, a stand-in until Coop can redeliver.

## 4. Mapping onto ROOST APIs

| Library feature | ROOST API used | Notes |
| --- | --- | --- |
| `syncItem` / `enqueueSync` | Coop `POST /api/v1/items/async` | delete = resubmit with `isDeleted` role (no withdraw API) |
| `report` | Coop `POST /api/v1/report` | no idempotency key; a retry after a timeout may duplicate |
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

These were found independently by both apps unless marked. Ranked by how much they limit the library. Evidence is in `findings/forum-findings.md` (`C*`) and `findings/photos-findings.md` (`G*`).

| # | Tool | Gap | Library workaround | Proper fix (upstream) |
| --- | --- | --- | --- | --- |
| R1 | Coop | **Webhook delivery isn't durable.** Each action webhook is sent exactly once: `publishAction` catches its own non-2xx error and returns `false` (`ActionPublisher.ts:732-751` on main), so the `withRetries` wrapper (`:234`) never retries; 4xx never retried; ignore callback sent once; no delivery log or redelivery; no API-key-readable decision history. Both apps lost decisions when down briefly. | Can't be worked around: replay only covers deliveries that arrived. Document; `doctor` warns. Prototype fix on local Coop branch `reitblatt/durable-action-webhooks` (BullMQ retries over 24 h, `Coop-Delivery-Id`); both E2E suites pass with and without it. | Durable queue with backoff over hours, delivery log, redeliver API, `GET /decisions?since=` for reconciliation |
| R2 | Coop | **Config and the signing key need a human session.** GraphQL only; the API key is rejected | `sync` takes an admin email and password from env | Service tokens or API-key scopes for config; REST endpoint for the public key |
| R3 | Coop | **Webhook semantics:** no delivery or decision id, no timestamp in the signature, signature doesn't cover the URL, unsigned if signing fails, three payload shapes, related-item actions lose policy and reason, appeal callback lacks reason, ignore callback lacks reporters | normalize; `Coop-Delivery-Id` dedupe where the prototype sends it (matched with the body hash, since the header isn't signed); ledger-based replay refusal for rule bodies; version-based ordering guard and Ignore version check; reject unsigned. Residual: a replayed moderator body re-applies a decision reversed since (3.4), for as long as the body is kept. Also accepted pending R3 (design-storage.md §8): versions an effect wrote count as newer for an Ignore unless their fields are `unversioned`; a stale Ignore's scope is everything before the latest version sent; a version Coop rejected counts as sent; an item with no sync row reads as current; a version is dated by its sync, not its write, so an Ignore between an edit and its sync is a full dismiss; a report rule's repeat on an unchanged item after an accepted appeal is refused (rules fire once per report, not per version); whitespace-only blank differences can make a genuine Ignore look stale | Versioned single event envelope with `eventId`, `decisionId`, `timestamp`, signed `t=` scheme |
| R4 | Coop | No pluggable image classifier: `CUSTOM` signal is a stub (`CustomSignal.ts`) | none (rely on HMA + rules + review) | HTTP custom signal (URL, auth header, score/label response) |
| R5 | Coop | No synchronous image path (sync endpoint doesn't hash; async has no completion event) | direct HMA gate | sync hashing, or an "evaluation complete" callback |
| R6 | Coop | No add-to-bank from a decision | `ban` effect calls HMA | built-in "add to bank" action type |
| R7 | Coop | No idempotency key on `/report` or `/items/async`; 201 before enqueue, enqueue errors swallowed; a concurrent report on an item can be dropped from its review job (forum) | retrying delivery from the report and appeal rows (design-storage.md §4); a decision on the item resolves all its accepted reports; `doctor` checks queues exist | `Idempotency-Key`; enqueue before 2xx; atomic job find-or-create per item |
| R8 | Coop | No withdraw/delete; no deep link or "job for item" in the console; first queue silently becomes default; default User type lacks display role | resubmit with `isDeleted`; test kit locks by item; `sync` creates queues in order and sets user roles | `DELETE /items/:id` closes jobs; job-by-item URL; explicit default flag |
| R9 | HMA | No auth; lookups unscoped unless `banks=` given (Coop passes it for CLIP lookups, but its PDQ matcher, `hmaService/index.ts:1245`, queries all banks and filters afterwards) | always pass `banks=` | auth + tenant scoping (or only reach HMA through Coop) |
| R10 | HMA | Bank additions take up to ~3 min to match; no forced rebuild; Docker HMA can't fetch `localhost` media | `waitForBankIndex`; `doctor` media check; `mediaBaseUrl` | index refresh endpoint / incremental index |
| R11 | Coop docs | 201 vs 204 for report; `t=,v1=` signature format that isn't sent; retries overstated; `data.images` vs any IMAGE field; no docs for field roles, rule JSON, GraphQL config | n/a | doc fixes |
| R12 | Coop | Concurrent strikes for one user can all miss a strike threshold, so its suspend never fires (photos) | none | apply strikes and check thresholds atomically per user |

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
- `ts.enqueueSync` (or the app's own job calling `ts.syncItem`) on create, edit and delete.
- `<ts-report-button>`, `<ts-appeal-form>`, `<ts-notifications>` and `<ts-my-reports>` in templates.

Expected: roughly 1,300 → under 250 lines of T&S code.

Result: done. T&S code went from ~1,300 lines (`src/coop/*` 458, `moderation.js` 195, `setup-coop.js` + `coop-admin.js` 315, T&S tables in `db.js` ~88, T&S routes in `server.js` ~140, T&S views ~110, plus the 22-line browser script) to ~210 (`tskit.config.js` 80, `src/trust-safety.js` 75, ~37 lines of `server.js`, ~16 of `views.js`, two state columns). Test helpers went from 223 to 90 lines. All 11 E2E scenarios pass through the library, with moderator decisions still made in Coop's review console.

**Photos.** Removed:

- `setup-coop.js`, `coopGraphql.js`, `coopClient.js`, `outbox.js`, `hma.js` and `webhookVerify.js`.
- Most of `moderation.js`.

Kept:

- The upload route, which calls `ts.media.check` and maps the verdict to status.
- Effects: remove, restore, hold, approve and suspend. `ban` is library-built-in via `bank:`.
- The `mediaUrl` signer, which is app-specific because media storage is the app's. The library ships a default HMAC signer.

Expected: roughly 1,100 → under 250 lines.

Result: done. T&S code went from ~1,090 lines (`setup-coop.js` + `coopGraphql.js` 364, `coopClient.js` + `outbox.js` + `hma.js` + `webhookVerify.js` + `moderation.js` 481, `media.js` + `config.js` 95, ~75 in `server.js`, ~22 in `views.js`, ~49 of T&S tables and columns in `db.js`) to ~224 (`tskit.config.js` 116, `src/trust-safety.js` 53, ~38 lines of `server.js`, ~16 of `views.js`, one `gate` column). Test plumbing went from ~132 to ~39 lines. `tskit sync` adopted the existing org with the same ids and adopted the existing bank seeds instead of re-adding them. All 11 E2E scenarios pass through the library, twice in a row, with moderator decisions still made in Coop's review console. Details and what is still app-side: `findings/photos-findings.md` §7.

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
| Coop stays unmodified except one local durable-delivery prototype; gaps become documented workarounds + upstream proposals | task constraint; mark's decision (section 8) |
| Osprey out of v1, optional event sink later | per-item needs; heavy runtime; no Coop hand-off |
| No classifier faked; classification = Coop signals available to the org | per task; R4 |
| Test kit decides through GraphQL by default, console driving optional | fast and deterministic; console driving is kept in the example suites to prove the real path |
| Express integration is `tskitRouter(ts, opts)` / `requireActive(ts, opts)`, not `ts.express()` | keeps `@tskit/core` free of an Express dependency; the router needs the app's `getUser` anyway |
| Media is a plugin: `createTrustSafety({ media: hmaMedia({ read }) })` → `ts.media` | core has no HMA dependency; `ban` actions call `ts.media.addToBank` |
| Storage interface is synchronous | lets library writes (reports, outbox rows) join the app's own `node:sqlite` transaction; see 3.6 |
| The outbox reads and library writes wait while an app transaction is open on the shared connection (`storage.busy()`); `submit()` is synchronous | rows enqueued inside an app transaction are sent only after it commits, awaited or not; library writes can't join an unrelated transaction held across an `await`; failures can't become unhandled rejections (3.6) |
| Field specs: `'string!'` marks a required field, `'ref:user'` a related item | one-line field declarations; Coop needs `required` per field |
| Extra action keys: `state`, `label`, `message`, `review`, `appealable`; entity `noun`; `media.gate.release`; `notifications.{messages,links}` | needed to reproduce the forum's exact user-facing behaviour (states shown to owners, per-action notification text, the appeal link) without app code |
| `canReport` hook, required | forum refuses reports on removed or deleted items; that is app visibility, not library state. A default of "anything that loads" let the report API answer 404 vs 201 for hidden items, revealing that they exist |
| `canView` hook for `/tskit/api/status/:ref`, default owner only; the route needs sign-in | the state of an item (held, blocked, suspended) is not public in either app; anonymous requests ran the app's loader |
| `describe` per entity for display names; content without a `displayName` role is "your comment" / "a comment" | reproduces the forum's notification wording |
| Strike/automated decisions are "Our automated filters", moderator decisions "A moderator" (`by` inferred: `actorEmail` → moderator, rules → rule, else strikes) | Coop sends no explicit source |
| A rule decision doesn't override an active moderator decision (including a dismiss) that is newer than the item's latest submission; after an edit, rules act again | Coop sends no ordering information; the app's own submissions are the versions rules run on. A guard on "any moderator decision ever" let one dismissed report disable rules on an item for good (3.4) |
| No time-window dedupe; `Coop-Delivery-Id` plus body hash when present, ledger identity of action bodies otherwise | Ignore bodies repeat legitimately; a 10-minute window both dropped real repeats and let replays through after it (3.4) |
| A byte-identical body is applied again after its decision was reversed unless rules triggered it (non-empty `rules`); a rule's is refused until the item has a newer version | Coop's action bodies carry no job or decision id, so a real repeat decision on an unchanged item (by a moderator, or an API-key `/actions` call, which has no `actorEmail`) looks exactly like a replay; dropping the real one leaves Coop and the app disagreeing silently. Rules fire once per version, so for them a newer version is the evidence. Refusals emit `webhook.refused` (3.4) |
| An Ignore whose item data isn't the latest submitted version only dismisses what came before that version | a delayed or replayed Ignore otherwise lifted holds a rule placed on the edited item and recorded a dismiss that blocked rules on it (3.4) |
| Ignore lifts gate holds, not gate blocks | a block is a known-bad match that no report job reviewed; dismissing a report about the item shouldn't publish it. An accepted appeal still lifts both |
| Undo, `then` and `media.gate.release` names must have an effect handler (checked by `createTrustSafety`) | they only exist to be run; a typo made "appeal accepted; reversed" restore nothing |
| Stored webhook deliveries are pruned after 7 days (`retention`) | unbounded growth, and every stored body is a replayable signed request; 7 days outlasts Coop's 24 h of retries for delivery-id dedupe |
| `createMediaSigner` requires a secret of 32+ characters; photos refuses to start without `SESSION_SECRET` and `MEDIA_URL_SECRET` | a missing env var meant a known default secret, letting anyone forge sessions or mint media URLs |
| Rules in the config cover `containsAny` and `matchesBank` only; other Coop signals (classifiers with keys, more operators) are configured in Coop's rule builder | `tskit sync` adopts by name and leaves rules it doesn't declare alone, so both coexist; the condition JSON for classifier signals depends on which integrations the org has keys for, which the two apps didn't use (G1/R4). Adding a `when.signal` form is a follow-up |
| Web Components are tested through both apps' E2E suites in a real browser, not unit tests | a DOM unit test needs a new dependency (jsdom or happy-dom); the markup they render is unit-tested (`markup.ts`) |
| `sync` adopts existing Coop objects by name and applies changes in three dependency stages (types/policies/banks → actions → rules/queues/callbacks/strikes) | the forum org already existed; ids for new objects are only known after the previous stage |
| Test image fixtures are PNG only (built-in zlib encoder, no image library) | no new dependency; photos keeps its own JPEG fixtures |
| Report button markup is phrasing content (`<span role=status>`) | a `<p>` inside the element broke out of a surrounding paragraph when parsed |
| The gate records holds/blocks against the item's owner and notifies them (`messages.gateHold`, `gateBlock`); the item must load when `check` runs, so apps insert it unpublished first | photos told uploaders at upload time; the library needs the owner to address the notice |
| An automated decision on an item the gate already acted on is recorded (Coop action id, policies: needed for appeals) but sends no second notice | the gate and Coop's rule match the same bank; photos' uploaders got two notices for one upload |
| `messages.released` goes to the owner when a dismiss lifts a hold | photos told uploaders their held photo was published |
| Accepted appeals remove media a `bank:` action added (HMA `DELETE /c/bank/{name}/content/{id}`, id kept in the ledger's `banked` column) and lift gate decisions | otherwise a reversed ban keeps blocking re-uploads, and the ledger kept the photo `blocked`. The route is in the running HMA (`curation.py` `bank_delete_content`; answers `{"deleted": 1}`, then the content 404s), and photos' ban E2E test appeals the ban and checks the content is gone |
| `target: 'creator'` action key | photos offers "Suspend uploader" on photo jobs; the console sends it with the photo as the item |
| `whenDeleted: 'record' \| 'ignore'` per entity, default `record` | forum records decisions on deleted posts (the author still gets the notice); photos treats them as no-ops |
| `sqliteStorage` adds columns missing from existing `tskit_*` tables | the ledger gained a column; existing app databases must keep working |
| `tskit sync` adopts a seed HMA already matches in its bank instead of adding it again | the photos org was seeded by the old script, whose record of that lived in a file the library doesn't read |
| `Moderator.submitInConsole({ decision: [...] })` | photos' moderator picks "Remove photo" and "Suspend uploader" in one decision |

### Dependencies

| Package | Version | Where | License |
| --- | --- | --- | --- |
| typescript | 6.0.3 | root dev | Apache-2.0 |
| vitest | 5.1.2 | root dev | MIT |
| @types/node | 24.19.4 | root dev | MIT |
| @types/express | 5.0.6 | root dev | MIT |
| express | ^5.0.0 (5.3.0 in dev) | peer of `@tskit/express` and `@tskit/nestjs` | MIT |
| @nestjs/common, @nestjs/core, @nestjs/platform-express | ^11.0.0 \|\| ^12.0.0 (12.6.3 in dev) | peers of `@tskit/nestjs` (11 is Nest's first on Express 5, whose route syntax it uses; Nest 11 is untested, 12 is) | MIT |
| reflect-metadata | ^0.2.2 (0.2.2) | `@tskit/nestjs` dev (Nest's peer) | Apache-2.0 |
| rxjs | ^7.8.2 (7.8.2) | `@tskit/nestjs` dev (Nest's peer) | Apache-2.0 |
| @playwright/test | ^1.50.0 (1.65.2 in dev) | peer of `@tskit/testing` | Apache-2.0 |
| multer | ^2.5.0 (2.5.0) | `examples/express` (upload parsing) | MIT |
| jpeg-js | ^0.4.4 (0.4.4) | `examples/shared` (JPEG test fixtures, `images.js`) | BSD-3-Clause |

Library runtime code otherwise uses Node built-ins only (`node:sqlite`, `node:crypto`, `node:zlib`, `fetch`).

## 8. Decisions from mark (2026-12-08)

1. **Coop changes:** Phase 3 is library-only, with workarounds for every gap and drafted upstream issues for mark to file. In addition there is one prototype Coop patch for durable webhook delivery (R1), on a local unpushed Coop branch. The library and its tests must pass with or without that patch.
2. **UI technology:** Web Components plus SSR helpers first; React wrappers later.
3. **Name:** keep `@tskit/*` as a placeholder; decide the name before anything is published.
