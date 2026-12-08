# R8: Withdraw an item, open the job for an item, and choose the default queue explicitly

- **Target repo:** roostorg/coop
- **Title:** `Add item withdrawal, a Review Console link to an item's job, and an explicit default queue`
- **Existing:** #552 (No obvious default queue by default) covers the third part; reference it and add the API angle there as a comment instead of repeating it here. #1100 (Report updates and resolution via API) is related to the first part. This draft can be split into separate issues.

## Problem

1. **No withdrawal.** When a user deletes their post, the app can only resubmit the item with the `isDeleted` role set. Open jobs for it stay in the queue, and a moderator may still act on deleted content. There is no `DELETE /items/:id` or "close jobs for this item".
2. **No link to an item's job.** The Review Console opens jobs only through "dequeue next" (with a 10-minute lock whose token is the reviewer). A moderator (or a test) can't open the job for a known item, and a skipped job is hidden from that reviewer for a while. Apps building an "open in Coop" button, or end-to-end tests of the moderator loop, have to find the job with `getExistingJobsForItem` and lock it through GraphQL.
3. **Implicit default queue.** The first queue an org creates silently becomes its default; there's no flag on create or update. A new org has no queue at all, and reports fail (see R7).
4. **Default User type without a display name role**, so reviewers see user ids instead of names until the type is edited.

## Evidence

- `server/routes/items/ItemRoutes.ts`: only `POST` routes under `/items`.
- `server/services/manualReviewToolService/modules/QueueOperations.ts:138`: `MANUAL_REVIEW_LOCK_DURATION_MS = 600_000`; `:353`: `is_default_queue: !orgHasQueuesAlready`.
- `server/services/moderationConfigService/modules/ItemTypeOperations.ts:266`: default User type created with `display_name_field: null`.
- Forum (C7, C8), photos (G7, G9, G10).

## Proposed fix

- `DELETE /api/v1/items/:typeId/:id` (API key, `items:write`): marks the item deleted and closes its open jobs with an automatic-close decision, which (per R3) produces an event the app can see.
- A Review Console route `/review/item/:typeId/:id` that finds the open job for the item and locks it for the current reviewer (with the usual permissions), plus the job URL in webhook payloads (R3).
- `isDefault` on queue create/update (GraphQL and the REST config API from R2), and a default queue created with the org.
- Give the default User type a `displayName` field and role.

## Why it matters for SDK integrations

Deletion races ("user deleted it before review") are routine; the app should be able to tell Coop instead of hoping the moderator notices. Deep links let an SDK put "Review in Coop" buttons in admin UIs and make test kits reliable. Explicit defaults remove the order-dependence that both example apps' provisioning scripts had to encode.
