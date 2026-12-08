# R1: Retry action webhooks durably and give each delivery an id

- **Target repo:** roostorg/coop
- **Title:** `Retry action, Ignore and appeal webhooks durably, with a delivery id`
- **Related:** #384 (Surface failed webhooks), #798 (Docs should recommend Redis persistence), #1198 (worker documentation), #1200 (Move jobs from BullMQ to Postgres)

## Problem

When Coop runs an Action (a Review Console decision, a proactive rule, a user-strike threshold) it POSTs a signed webhook to the action's callback URL. If the receiving app is down for a few seconds, the decision never reaches it:

- `publishAction` is wrapped in `withRetries({ maxRetries: 5, initialTimeMsBetweenRetries: 5, maxTimeMsBetweenRetries: 500 })`, but `publishAction` catches every error and returns `false`, so the wrapper never retries anything. In practice each action webhook is sent exactly once.
- 4xx responses return `false` without a retry, including 408 and 429.
- The Ignore callback (org-wide `ignoreCallbackUrl`) is sent once, and its response status is not checked.
- The appeal decision callback throws on a non-2xx response; the error is logged and the decision is not sent again.
- Nothing is persisted, so a Coop restart during a receiver outage also loses the delivery.
- Webhooks carry no delivery id, so receivers dedupe on a hash of the body, which can't tell a retry from a second, identical decision.
- `docs/api/actions.md` says failed deliveries "are retried up to five times with exponential backoff".

## Evidence

- `server/rule_engine/ActionPublisher.ts:234`: the `withRetries` wrapper. `:534-538`: 4xx returns `false`, other non-2xx throws. `:732-751`: the catch-all that returns `false`, so the throw never reaches `withRetries`.
- `server/iocContainer/index.ts:1145-1181`: Ignore callback, one `fetchHTTP` call, result ignored. `:1230-1258`: appeal callback, throws on `!appealResponse.ok`.
- `server/services/manualReviewToolService/modules/JobDecisioning.ts:718`: `// TODO: use proper publishing to a durable queue and retry` (the decision's side effects run fire-and-forget after the decision is stored).
- Two independently built example apps measured this. The forum app saw exactly one attempt on HTTP 500; the photos app, down for 15 s, never received the decision.

## Proposed fix

A prototype is on the local branch `reitblatt/durable-action-webhooks` (commit `8a1b318`, not pushed):

- A new `WebhookDeliveryService` sends all three webhooks. The first attempt stays inline, as today, so a successful delivery adds no latency.
- If the first attempt fails with a network error, a timeout (30 s, new), 5xx, 408, 425 or 429, the delivery (URL, headers, exact body string) is added to a BullMQ queue `webhook-delivery` in the existing Redis. Other statuses (3xx, other 4xx) are treated as the receiver refusing the request and are not retried.
- A new `WebhookDeliveryWorker` (run like `ItemProcessingWorker`) retries with jittered exponential backoff: 10 s doubling to 1 h, for 24 h from the first attempt. `WEBHOOK_RETRY_INITIAL_DELAY_SECONDS`, `WEBHOOK_RETRY_MAX_DELAY_SECONDS`, `WEBHOOK_RETRY_WINDOW_SECONDS` and `WEBHOOK_ATTEMPT_TIMEOUT_MS` change it. The schedule is stored with the job, so it survives restarts and config changes.
- Every request carries a `Coop-Delivery-Id` header (UUID v4), the same on every retry; it is also the BullMQ job id, so a delivery is never queued twice.
- Each attempt is signed again with the org's current key, over the exact stored body. The key may rotate during a 24 h window; the body bytes never change.
- Deliveries that exhaust their retries stay in the queue's failed set for 7 days and are logged (no body or headers, which can hold credentials).
- No migration and no new dependency.

Open points for maintainers:

1. The worker must be deployed, or retries never run (see #1198). An alternative is to start the consumer inside `ItemProcessingWorker`.
2. Durability is only as good as Redis persistence (#798). If #1200 moves jobs to Postgres, this queue could follow.
3. The action log records the first attempt only: an action whose first attempt failed shows as failed even after a retry succeeds, and `bulkExecuteActions` reports `success: false`. A caller that re-runs the action creates a second delivery with a new id.
4. The window between storing a decision and the first attempt is still not durable (the `JobDecisioning.ts:718` TODO). Closing it needs the decision's side effects to be enqueued, not just failed deliveries.
5. Follow-ups: honour `Retry-After`, a per-org delivery log in the UI (#384), and a redeliver API.

## Why it matters for SDK integrations

An SDK can make its own outbound calls to Coop durable with an outbox, but it cannot make Coop's calls to the app durable. A decision lost during an app deploy leaves content up after a moderator removed it, or a user suspended after their appeal was granted, and the app has no API-key-readable decision history to reconcile from. Both example apps had to document this as an unfixable gap. A stable delivery id also replaces fragile body-hash dedupe.
