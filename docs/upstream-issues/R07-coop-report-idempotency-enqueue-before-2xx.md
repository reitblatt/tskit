# R7: Idempotency keys, and enqueue reports before answering 201

- **Target repo:** roostorg/coop
- **Title:** `Accept an Idempotency-Key on /report and /items/async, and enqueue reports before returning 201`
- **Related:** #647 (closed; `/items/async` no longer returns 202 while Redis is down), #1580 (reports silently filing nothing in one NCMEC case)

## Problem

1. **`POST /api/v1/report` answers 201 before the report is in a queue.** The handler sends `201 { reportId }`, then enqueues the job to manual review in the background. If the enqueue fails (no queue yet in a new org, routing error, Redis down), the error is only logged; the client has a `reportId` for a report no moderator will see.
2. **A concurrent report on an item can be silently dropped from its review job (a moderator never sees it), and the job is then listed twice.** `ManualReviewToolService.enqueue` looks up the item's open job in the target queue and either merges the report into it or adds a new job, with no lock or upsert between the lookup and the add. When two reports on one item overlap, both find no job and both call `addJob`. The BullMQ job id is per item, so BullMQ ignores the second add and that report never reaches the job's `reportHistory`. `addJob` still returns a job with a fresh external id, so `enqueue` logs a second `job_creations` row and the item's job lists twice. Because `/report` answers 201 before it enqueues, the client can't prevent this: reports sent one after the other, each after the previous 201, still overlap in Coop.
3. **No idempotency key.** `reportId` is a fresh `uuidv1()` on every request, and `/items/async` has no request id either. A client that times out and retries (any outbox does) files the report twice, or re-runs rules and re-fires actions for the item.

## Evidence

- `server/routes/reporting/submitReport.ts:53`: `const reportId = uuidv1()`; `:275`: `res.status(201).json({ reportId })`; `:290-416`: enqueue afterwards, failures logged ("Failed to enqueue report to manual review queue").
- `server/routes/reporting/submitReport.ts:275` answers 201, then `:288` runs `runEnabledRules` and `:340` calls `ManualReviewToolService.enqueue`. In `server/services/manualReviewToolService/manualReviewToolService.ts` ~531-575, `enqueue` calls `queueOps.getJobFromItemId(…)`, then `updateJobForQueue` if a job exists or `addJob` if not: a find-or-create with no lock.
- `server/services/manualReviewToolService/modules/QueueOperations.ts`: `addJob` (from :1021; its doc at :1017-1019 says it "does nothing if a job already exists in that queue for the same item") uses the per-item `bullJobId = itemIdToBullJobId(item)` (:1045) as BullMQ's `jobId` (`queue.add` at :1062, `jobId: bullJobId` at :1075). BullMQ ignores an add whose `jobId` exists, but `Job.create` returns the caller's data, so `addJob` returns a job whose external id is fresh (`bullJobIdtoExternalJobId` appends a new `uuidv1()`, :2567-2578). Its re-read at :1087 notices the ignored add only to fix the pending-job index; the result still carries the dropped report.
- `manualReviewToolService.ts:635-650` then inserts a `job_creations` row for that fresh id, and `getExistingJobsForItem` (`QueueOperations.ts:2392-2430`) fetches the same Bull job once per `job_creations` row, so the item's one job lists twice.
- tskit forum E2E (two users report one post within a second): Coop's database has two `job_creations` rows for the post (item `p_JDAjfRfMNcmI`) written 1 ms apart, the post's job lists twice, and its `reportHistory` holds only one of the two reports Coop answered 201 for.
- Forum example (C4, C5): reports filed before the first queue existed returned 201 and vanished; the outbox can duplicate a report on timeout.
- Item types are read with `getItemTypeEventuallyConsistent` in `makeItemSubmission.ts`; a miss answers 400 "We could not find an Item Type…", the same status as a malformed payload.
- Photos example (G8): resubmitting an item re-runs rules and re-fires actions.

## Proposed fix

- Enqueue (or at least persist durably) before responding. Return 201 only after the job is in a queue; return 503 for a transient failure and 422 for "no queue can take this report", so clients retry or fix configuration.
- Make the job find-or-create atomic per item and queue: a per-item lock (e.g. a Redis lock on the BullMQ job id) around the lookup and the add, or an upsert keyed by item and queue, so a concurrent report merges into the item's job and no report is lost.
- Have `addJob` detect an ignored add (the stored job's `id` differs from the one it built) and report it, so `enqueue` merges the report into the stored job instead of returning the caller's data and logging a second `job_creations` row.
- Give "item type not found" on `/items/async`, `/report` and `/report/appeal` a distinct, documented error code (or answer 503 while the item-type cache hasn't caught up). Item types are read from an eventually consistent cache, so this 400 is transient right after a config change; clients today match the message text to tell it from a payload Coop will never accept.
- Accept an `Idempotency-Key` header (or a client `reportId` field) on `/report`, `/report/appeal` and `/items/async`. Store key → response for 24 h per org (Redis is enough); a repeat with the same key and body returns the stored response without side effects, a repeat with a different body returns 409.

## Why it matters for SDK integrations

An SDK sends reports and items through an outbox that retries on timeout, which is the only way to be durable on the app side. Without idempotency keys, durable means duplicated; with 201-before-enqueue, a success response doesn't mean the report exists, and a client can't order its reports so that each one reaches a moderator.
