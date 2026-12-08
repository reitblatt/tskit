# R3: One versioned, fully signed webhook event envelope

- **Target repo:** roostorg/coop
- **Title:** `Send webhooks as one versioned event with event id, decision id and a timestamped signature`
- **Related:** #1681 (post-quantum webhook signatures, a good moment to introduce a versioned signature header), #384, R1 (adds `Coop-Delivery-Id` but not the rest)

## Problem

Receivers have to reverse-engineer what a webhook means:

1. **No event or decision id.** One moderator decision produces N webhooks (one per action, plus related-item actions) with nothing linking them. (R1's prototype adds a per-delivery id; it doesn't group a decision.)
2. **No timestamp in the signature.** `Coop-Signature` is RSASSA-PKCS1-v1_5 over the body only, so a captured request can be replayed forever.
3. **The URL isn't signed.** A request for "suspend user" captured from one action URL verifies on any other URL, so routing by URL (as the forum app first did) is unsafe.
4. **Unsigned on failure.** If signing throws (e.g. the org has no key), Coop sends the request without a `Coop-Signature` header instead of failing.
5. **Three payload shapes.** Actions send `{item, action, policies, rules, custom, ...}`, Ignore sends `{id, typeId, data, ncmecMedia?}`, appeals send `{appealId, appealDecision, item, appealedBy, custom}`. Receivers classify by shape.
6. **Missing context.** Related-item actions in a decision (e.g. suspend the author while reviewing their post) arrive with no policies and no reason; the appeal callback has no moderator reason and doesn't say which actions to undo; the Ignore callback has no reporters, report ids, moderator or job id; `reportHistory` entries have no `reportId`; nothing says whether a human, a rule or a strike threshold acted, or in what order two decisions on one item were made.
7. **Ignore URL is cached** for up to 10 minutes after it is changed.

## Evidence

- `server/services/networkingService/index.ts:216-254`: signs the body only; line 247 "Swallow exception and don't attach a signature header".
- `server/rule_engine/ActionPublisher.ts` (CUSTOM_ACTION body); `server/iocContainer/index.ts:1145-1181` (Ignore body), `:1199-1229` (appeal body); `getIgnoreCallbackEventuallyConsistent` factory at `:1682`.
- `docs/api/partial-items.md:21` documents `Coop-Signature: t=...,v1=...`, which Coop does not send.
- Forum findings C3, C6; photos findings G5. Both apps built body-hash dedupe, a "human decision wins over automation" ordering guard and three parsers.

## Proposed fix

Additive and versioned, so existing receivers keep working:

- A new opt-in per callback (or per org) `payloadVersion: 2` that sends one envelope for every kind:
  ```json
  {
    "id": "evt_…",            // event id, stable across retries (= Coop-Delivery-Id)
    "type": "action.executed" | "job.ignored" | "appeal.decided",
    "createdAt": "2026-12-08T12:00:00Z",
    "decision": { "id": "…", "jobId": "…", "queueId": "…", "source": "MODERATOR" | "RULE" | "USER_STRIKE" | "API" },
    "actor": { "email": "…" },
    "item": { "id": "…", "typeId": "…", "typeName": "…" },
    "action": { "id": "…", "name": "…" },
    "policies": [ … ],          // also on related-item actions
    "reason": "…",
    "reports": [ { "reportId": "…", "reporter": { … }, "reason": "…" } ],
    "appeal": { "id": "…", "decision": "ACCEPT", "actionsUnderAppeal": [ … ] },
    "custom": { … }
  }
  ```
- A signature header that covers a timestamp and the URL, e.g. `Coop-Signature: t=<unix>,v2=<base64 sig over "t.METHOD.URL.body">`, keeping the bare v1 value for old receivers during a deprecation period. Document a 5-minute tolerance. This is also where a post-quantum algorithm (#1681) can be added as `v3`.
- Fail the delivery (and retry it, per R1) when signing fails instead of sending it unsigned.
- Invalidate the Ignore URL cache when the setting changes.

## Known limits in tskit that this would remove

tskit judges replays and ordering from item versions (its outbox rows) because Coop sends no decision id or timestamp. These gaps are accepted as they are until Coop sends them:

- A row parked on a 4xx after earlier retryable failures may already have reached Coop, but is no longer counted as a version Coop has.
- The mark on item versions submitted by effects (AsyncLocalStorage) also covers timers and queues an effect starts, so a later app submission scheduled from inside an effect counts as the library's.
- A rule-triggered action repeated after an accepted appeal on an unchanged item is refused: tskit assumes rules fire once per version, but a report rule fires once per report.
- Values that differ only in whitespace-only blanks (`' '` vs missing for a string field) can make a genuine Ignore look like it is about an older version.

## Why it matters for SDK integrations

An SDK's webhook middleware should be "verify, dedupe by id, dispatch on type". Without ids, timestamps and one shape, every integration re-implements hash dedupe, replay windows, three parsers and an ordering guard, and still can't tell a retry from a second decision or link the "remove post" and "suspend author" halves of one decision for a single user notification.
