# R12: Concurrent strikes can all miss the user's strike threshold

- **Target repo:** roostorg/coop
- **Title:** `Apply user strike thresholds atomically, so concurrent strikes can't skip a threshold`

## Problem

`UserStrikeService.applyUserStrikeFromPublishedActions` reads the user's strike total, inserts the new strike, then checks the org's thresholds against the total it read before the insert. Nothing serializes this per user. When actions that carry strikes for one user run at the same time (several of the user's items actioned by rules within a moment), each can read a total from before the others' inserts, so none of them sees the threshold crossed and the threshold's actions (e.g. suspend) never fire. The strikes are all stored, so the user sits at or above the threshold with no action taken, and a later strike won't fire it either: the check skips thresholds the total it reads has already reached.

## Evidence

- `server/services/userStrikeService/userStrikeService.ts` ~105-160: `getUserStrikeValue` (:123, a `sum(user_strike_count)` over `user_strikes`, :53-67), then `applyUserStrike` (:128, a Scylla insert, :222-246), then thresholds filtered with `it.threshold > currentUserStrikes` and `currentUserStrikes + currentStrikesToApply >= it.threshold` using the earlier read.
- `user_strikes` has `PRIMARY KEY ((org_id, user_identifier), created_at, policy_id)` (`db/src/scripts/scylla/2025.12.03T00.00.00.initial-schema.cjs:83-92`) and `created_at` is `new Date()`, so two strikes for one user and policy in the same millisecond also overwrite each other.
- tskit photos E2E ("repeat offender": one user uploads three known-bad images, a rule removes each with one strike, threshold 3 suspends): it flakes. In the failing run the app received all three remove webhooks and no suspend; the rerun passed.

## Proposed fix

- Serialize strike application per user (e.g. a Redis lock on org + user around read, insert and threshold check), or compute the threshold check from the total after the insert, firing a threshold when the new total crosses it and recording that it fired so two concurrent strikes don't both fire it.
- Make the strike row key unique per strike (e.g. add the action correlation id or a timeuuid to the clustering key) so same-millisecond strikes don't overwrite each other.

## Why it matters for SDK integrations

Automated rules action a user's items concurrently whenever the user uploads several at once, which is exactly the repeat-offender case thresholds exist for. An app can't work around it: it doesn't see strikes, only the suspend webhook that never arrives.
