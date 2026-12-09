# R7: Idempotency keys, and enqueue reports before answering 201

- **Target repo:** roostorg/coop
- **Title:** `Accept an Idempotency-Key on /report and /items/async, and enqueue reports before returning 201`
- **Related:** #647 (closed; `/items/async` no longer returns 202 while Redis is down), #1580 (reports silently filing nothing in one NCMEC case)

## Problem

1. **`POST /api/v1/report` answers 201 before the report is in a queue.** The handler sends `201 { reportId }`, then enqueues the job to manual review in the background. If the enqueue fails (no queue yet in a new org, routing error, Redis down), the error is only logged; the client has a `reportId` for a report no moderator will see.
2. **No idempotency key.** `reportId` is a fresh `uuidv1()` on every request, and `/items/async` has no request id either. A client that times out and retries (any outbox does) files the report twice, or re-runs rules and re-fires actions for the item.

## Evidence

- `server/routes/reporting/submitReport.ts:53`: `const reportId = uuidv1()`; `:275`: `res.status(201).json({ reportId })`; `:290-416`: enqueue afterwards, failures logged ("Failed to enqueue report to manual review queue").
- Forum example (C4, C5): reports filed before the first queue existed returned 201 and vanished; the outbox can duplicate a report on timeout.
- Item types are read with `getItemTypeEventuallyConsistent` in `makeItemSubmission.ts`; a miss answers 400 "We could not find an Item Type…", the same status as a malformed payload.
- Photos example (G8): resubmitting an item re-runs rules and re-fires actions.

## Proposed fix

- Enqueue (or at least persist durably) before responding. Return 201 only after the job is in a queue; return 503 for a transient failure and 422 for "no queue can take this report", so clients retry or fix configuration.
- Give "item type not found" on `/items/async`, `/report` and `/report/appeal` a distinct, documented error code (or answer 503 while the item-type cache hasn't caught up). Item types are read from an eventually consistent cache, so this 400 is transient right after a config change; clients today match the message text to tell it from a payload Coop will never accept.
- Accept an `Idempotency-Key` header (or a client `reportId` field) on `/report`, `/report/appeal` and `/items/async`. Store key → response for 24 h per org (Redis is enough); a repeat with the same key and body returns the stored response without side effects, a repeat with a different body returns 409.

## Why it matters for SDK integrations

An SDK sends reports and items through an outbox that retries on timeout, which is the only way to be durable on the app side. Without idempotency keys, durable means duplicated; with 201-before-enqueue, a success response doesn't mean the report exists.
