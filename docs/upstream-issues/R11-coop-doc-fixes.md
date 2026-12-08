# R11: Documentation fixes found while integrating

- **Target repo:** roostorg/coop
- **Title:** `docs: fix report status code, signature format, webhook retry claims and image hashing field`
- **Existing:** #880 (closed) fixed the code for hashing any IMAGE field; the docs still describe the old behavior. #1198 (worker documentation) is related to item 5.

## Problems

1. **Report status code.** `docs/api/errors.md:11` says report and appeal submissions return `204 No Content`; `docs/api/report.md:113` and `server/routes/reporting/submitReport.ts:275` return `201 Created` with `{ reportId }`.
2. **Signature format.** `docs/api/partial-items.md:21` shows `Coop-Signature: t=1234567890,v1=5f7d8e9...`. Coop sends a bare base64 RSASSA-PKCS1-v1_5 signature over the body (`server/services/networkingService/index.ts:216-254`, `docs/development/api-auth.md`).
3. **Webhook retries.** `docs/api/actions.md:36` says "Failed deliveries are retried up to five times with exponential backoff." In practice each delivery is attempted once (see R1: `ActionPublisher.ts:234` wraps a function that never throws). Fixed together with R1 on the prototype branch; if R1 doesn't land, the sentence should say deliveries are attempted once.
4. **Image hashing field.** `docs/api/items.md:42` and `docs/api/report.md:58` say `data.images` triggers HMA hashing; since #880 any field of type IMAGE (or array of IMAGE) is hashed.
5. **Missing reference docs** that both example apps had to learn from source and tests:
   - item type field roles and their constraints (`creatorId` must be a RELATED_ITEM, `parentId` needs `threadId` and `createdAt`, the RELATED_ITEM value shape);
   - rule condition JSON for the GraphQL `createContentRule` mutation (the signal id is itself a JSON string);
   - the GraphQL configuration API in general (until R2's REST endpoints exist);
   - which workers must run (`ItemProcessingWorker`, and `WebhookDeliveryWorker` if R1 lands).

## Evidence

Forum findings D1–D4, photos findings G5 and G10. File and line references above.

## Proposed fix

Correct items 1–4 in place (present tense, describing current behavior). Add a "Field roles" section to `docs/api/item-types.md`, a "Rules via GraphQL" page with one worked example per signal kind, and a workers table in the deployment guide (#1198).

## Why it matters for SDK integrations

Every one of these cost one of the example apps time, and each will cost every adopter the same until fixed. Wrong status codes and signature formats in docs lead directly to broken verification and retry logic in client code.
