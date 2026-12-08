# R5: Synchronous image evaluation, or an "evaluation complete" callback

- **Target repo:** roostorg/coop
- **Title:** `Hash images on the synchronous content endpoint, or report when async evaluation finishes`
- **Related:** #880 (closed: hashing only fired for an `images` field), #1594 (retroactive matching)

## Problem

An app that wants to gate an upload ("don't publish until we know it isn't known-bad") has no way to get Coop's answer:

- The synchronous content endpoint (`POST /api/v1/content`) runs rules but never hashes image fields, so hash-bank rules can't match there.
- `POST /api/v1/items/async` hashes images and runs rules, but tells the app nothing when evaluation finishes. If no rule matches, no webhook is sent, so "nothing matched" is indistinguishable from "not evaluated yet".
- Hashing failures are silent: `hashImageFields` swallows the error and stores empty hashes, and the image-similarity signal then throws "No hashes found", so the rule never matches and nothing reports why.

## Evidence

- `server/routes/content/submitContent.ts`: never calls `addHashesToImageFields` (used by `server/routes/items/submitItems.ts:107` and `server/routes/reporting/submitReport.ts:106`).
- `server/routes/items/hashImageFields.ts:94-95`: a hashing failure returns the field with `hashes: {}`; `:137-138` drops bank matches on error.
- Photos example (G2, G6): had to call HMA `/m/lookup` directly, a second integration with its own failure policy ("HMA down: hold for owner").

## Proposed fix

Either (both are useful):

1. Hash image fields in `submitContent` (with a timeout) so hash-bank rules can match synchronously, and return the matched rules/actions in the response. Return an explicit error or flag when hashing fails instead of evaluating without hashes.
2. An optional per-org "evaluation complete" callback (or a `callbackUrl` on the `/items/async` request) sent after rules run for a submission, with `{ itemId, submissionId, matchedRules, actions }`, including the empty case. It would use the same durable delivery as R1.

## Why it matters for SDK integrations

Pre-publish gating is the most common T&S pattern for media. Without it, an SDK has to integrate HMA directly next to Coop: two services, two configurations of the same banks, and policy split between Coop rules and app code. An explicit "evaluated, nothing matched" lets apps publish held content without a timeout guess.
