# Findings: Snapshare (App B) integrated directly with Coop and HMA

Source material: `INTEGRATION_LOG.md` (written as the app was built). This file is the summary.

## 1. What I built

Snapshare: Express 5, server-rendered HTML, `node:sqlite`, images on local disk (port 4200). Users sign up, upload a photo with a caption, browse a public feed, report photos, see their own photos with moderation status, get in-app notifications, delete photos and appeal removals.

Flow:

1. **Upload gate.** The app calls HMA `/m/lookup` synchronously, restricted to its own banks. A known-bad match is **blocked**, a needs-review match is **held** (visible only to the uploader), otherwise the photo is **published**. If HMA errors, the photo is held.
2. **Submission.** A retrying outbox sends the photo to Coop's `/items/async`. Reports go to `/report`, appeals to `/report/appeal`.
3. **Coop** fetches the signed image URL, hashes it through HMA, and runs rules (bank matches, caption terms), review queues, strikes and appeals.
4. **Callbacks.** Coop sends signed webhooks to three endpoints:
   - `/webhooks/coop/action`: custom actions; each action sets an `effect` string in `callbackUrlBody`.
   - `/webhooks/coop/ignore`: the "Ignore" decision.
   - `/webhooks/coop/appeal`: appeal ACCEPT or REJECT.
5. **Ban.** The "remove and ban" handler adds the image bytes to the known-bad bank with HMA `POST /c/bank/<hma_name>/content`.

`scripts/setup-coop.js` provisions, idempotently: a Photo item type plus display roles on the default User type; 3 policies; 2 banks (created through Coop); 5 custom actions (remove with strike, remove+ban with strike, hold, approve, suspend); review and appeals queues; 3 rules (known-bad → remove; needs-review → hold + enqueue; caption terms → hold + enqueue); appeals settings and the ignore callback URL; a 3-strike threshold that triggers suspend; seed images in HMA, waiting until HMA's index includes them.

Classification: no image classifier is used, and none is faked in the app (see G1).

## 2. How to run

```bash
pnpm install --ignore-workspace
cp .env.example .env              # fill in API key and admin password
pnpm setup:coop
bash scripts/install-browser-libs.sh
pnpm start
pnpm test:e2e
```

Local-dev requirements: `MEDIA_BASE_URL=http://172.18.0.1:4200` (HMA runs in Docker and cannot fetch `localhost` URLs), and the app listens on all interfaces so HMA can reach it.

Coop org: **Photos Example**, admin `photos-admin@example.com`.

## 3. Integration surface a library would replace

About 1,100 of roughly 1,840 lines are T&S integration; the photo app itself is about 350.

| Module | LOC | What it does | Library equivalent |
| --- | ---: | --- | --- |
| `scripts/setup-coop.js` | 320 | GraphQL provisioning of everything above, bank seeding, waiting for the HMA index | declarative config + `sync` CLI |
| `src/ts/coopGraphql.js` | 44 | session login + GraphQL | admin client with API-key auth |
| `src/ts/coopClient.js` | 64 | REST items/report/appeal; maps app users and photos to Coop items | `submit` / `report` / `appeal` with typed schemas |
| `src/ts/outbox.js` | 69 | durable, retrying delivery to Coop | built-in outbox |
| `src/ts/hma.js` | 55 | lookup restricted to own banks; add-to-bank | `checkMedia(bytes)`, `bank(itemId)` |
| `src/ts/moderation.js` | 276 | upload gate; decision → app effects; idempotency; human decisions win over automation; no-ops for deleted items; appeal bookkeeping; notifications | `gate()` + `on(decision)` handlers |
| `src/ts/webhookVerify.js` + webhook routes in `server.js` | 17 + ~35 | raw-body signature check, 3 payload formats, response codes | webhook middleware |
| `src/media.js` | 55 | signed 30-day media URLs reachable from Docker HMA, Coop and the moderator's browser | media URL signer |
| T&S tables in `db.js` + status UI in `views.js` | ~45 + ~40 | moderation status, events, notifications, appeals | storage adapter + UI components |
| Coop/HMA parts of `tests/e2e/helpers.js` | ~90 | wait for job, clear queues, drive review console, synthetic images | test kit |

## 4. Pain points, ranked

1. **Configuring Coop programmatically** (~3 h). GraphQL-only, needs a session cookie from a human account's password; rule-condition JSON is undocumented and the signal id is itself a JSON string; union/interface fragments everywhere; no upsert.
2. **No synchronous answer for images.** Forced a second integration directly with HMA, and a decision about what to do when HMA is down.
3. **Silent media-fetch failure** with HMA running in Docker (~30 min to find).
4. **Webhook behaviour.** Three payload formats; about 2 s of retries; no event id, ordering information or timestamp in the signature. The app had to build deduplication, idempotent effects, and a "human decisions win over automated ones" rule.
5. **Media privacy.** Coop needs a URL that grants access on its own, valid as long as a job or appeal can wait (30 days here). It bypasses the app's visibility rules, and moderators' browsers load it directly.
6. **Appeals bookkeeping.** To file an appeal the app must store Coop's action ids and policies from earlier webhooks. The appeal decision doesn't say what to undo.
7. **Testing the moderator loop.** No deep link to a job in the console; Skip hides a job from that reviewer for a while; no "nothing matched" signal; banned images take up to 3 minutes to be matchable; Chromium needed 17 missing libraries plus fonts, installed without root.

## 5. ROOST-tool gaps (with evidence)

| # | Tool | Gap | Evidence |
| --- | --- | --- | --- |
| G1 | Coop | No HTTP custom signal / pluggable classifier | `signals/CustomSignal.ts` is `UnusedCustomSignal`: disabled, `run()` throws. Plugins need an installed package, config entry and restart. Only image classifiers need paid/approved keys. |
| G2 | Coop | Sync endpoint can't hash images; async has no completion event | `routes/content/submitContent.ts` never calls `addHashesToImageFields` |
| G3 | Coop | No add-to-bank from a decision | `HmaService.addContentToBank` (`hmaService/index.ts:1127`) used only by the CLI seeder; no mutation, route, action type or button |
| G4 | Coop | Webhook delivery isn't durable | `rule_engine/ActionPublisher.ts`: 5 retries ≤500 ms apart, 4xx never retried; no DLQ, redelivery or reconciliation API. Confirmed: app down 15 s loses the decision. |
| G5 | Coop | Weak webhook semantics | No event id/ordering, no timestamp in signature; "Ignore" goes to an org-wide URL (`iocContainer/index.ts` ~L1145), sent once, URL cached 10 min; appeal decisions use a third format; `docs/api/partial-items.md` shows a `t=,v1=` signature format that isn't what's sent |
| G6 | Coop | Hash failures are silent | `hashImageFields.ts` swallows the error, stores empty hashes; `ImageSimilarityMatch.ts` throws "No hashes found"; rule never matches |
| G7 | Coop | Config needs a user session; no declarative config | New org has no queues; first queue created becomes default (`QueueOperations.ts`) |
| G8 | Coop | No item withdrawal/`DELETE`; no idempotency key on `/items/async` | Resubmitting re-runs rules and re-fires actions |
| G9 | Coop | No deep link to a review job | `dequeueNextJobWithLock` serves "next job"; reviewer skip set is sticky |
| G10 | Coop | Small defaults and doc mismatches | Default User type has no `displayName` role (uploaders show as ids); docs say only `data.images` triggers hashing, code hashes any IMAGE field |
| G11 | HMA | No auth, no tenant scoping | Lookups without `banks=` search every org's banks; Coop's matcher does that and filters afterwards |
| G12 | HMA | Banked content takes up to ~3 min to match | Index rebuild every 120 s, cache refresh 60 s (`omm_config.py`); no forced rebuild |
| G13 | HMA (local dev) | In Docker it can't reach `localhost` media URLs; nothing checks this | |

## 6. What I'd want from a library

- **Server:** `createTrustSafety({ coop, media, store })` and `defineContent('photo', { image, caption, owner })`; a synchronous gate `check()` returning allow / hold / block; durable `submit`; `report`; `appeal` that remembers action ids itself; `withdraw`.
- **Webhooks:** one handler that verifies signatures and merges the three formats into one typed event (`eventId`, `itemId`, decision, human or rule, policy, reason); deduplicates; lets human decisions win over automated ones; calls `on('remove' | 'hold' | 'approve' | 'ban' | 'suspend' | 'appeal.accepted', ...)`; runs a reconciliation poll (needs a new Coop API).
- **Config:** declarative policies, actions, rules, banks and queues, applied idempotently by a `sync` CLI with API-key auth. Actions map to semantic effects; the `callbackUrlBody.effect` pattern worked well.
- **Client components:** `UploadStatus`, `ReportButton`, `AppealForm`, `ModerationNotifications`, user-facing wording per policy.
- **Media:** a signed-URL helper with a host containers can reach, plus a startup check that HMA can fetch it.
- **Dev/test tooling:** a `doctor` command (services reachable, webhook reachable from Coop, media reachable from HMA, signing key current); synthetic image fixtures; `moderate(itemId, decision)`, `waitForJob`, `waitForBankIndex`; queue reset for a test org; a rootless Playwright bootstrap.
- **Needed from the ROOST tools themselves:** G1, G2, G3, G4/G5, G7, G8, G9, G11, G12.

Osprey: evaluated, not used. It needs about 10 containers (Kafka, Druid, Zookeeper…), has no perceptual hashing and no Coop link. Worth revisiting for behavioural abuse patterns such as upload bursts from new accounts.

## 7. Test results

`pnpm test:e2e`: 11 of 11 passing (2.5 min), real app + real Coop API/worker/review console + real HMA. Moderator decisions are made by clicking in Coop's review console; GraphQL is used only to wait for job creation and clear queues before moderator tests.

```
Running 11 tests using 1 worker
  ✓ benign upload is published and publicly visible (5.8s)
  ✓ known-bad bank match is blocked before publishing: exact copy (705ms)
  ✓ known-bad ... slightly altered copy (brightness, noise, JPEG re-encode) (715ms)
  ✓ post-publish takedown: a Coop caption rule quarantines an already-published photo (2.7s)
  ✓ webhooks without a valid Coop signature are rejected (30ms)
  ✓ repeat offender: Coop user strikes from 3 blocked uploads suspend the account (2.1s)
  ✓ graylist match is held pre-publish; moderator "Ignore" in Coop restores it (3.9s)
  ✓ caption rule -> moderator removes in Coop -> uploader appeals -> moderator accepts -> restored (7.5s)
  ✓ race: uploader deletes a held photo before the moderator decides; the decision is a no-op (6.3s)
  ✓ user report -> moderator removes and suspends the uploader in Coop (6.0s)
  ✓ moderator "remove and ban" adds the image to the HMA bank; re-uploads are then blocked (1.9m)
  11 passed (2.5m)
```

Measured latency: HMA sync lookup p50 29 ms / p95 76 ms; upload → Coop rule webhook p50 141 ms, max ~2.9 s; moderator Submit → app webhook < 1 s; ban → re-upload blocked ~1–2 min (up to ~3 min by HMA config).
