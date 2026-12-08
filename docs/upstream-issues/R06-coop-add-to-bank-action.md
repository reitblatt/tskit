# R6: An "add to hash bank" action type

- **Target repo:** roostorg/coop
- **Title:** `Add a built-in action that adds an item's media to a hash bank`
- **Existing:** #196 (Add reported images to HMA bank) and #1414 (Manage Hash Bank content from Coop) are close. This could be a comment on #196 with the action-type proposal below rather than a new issue.

## Problem

When a moderator removes an image and wants future copies blocked, Coop has no way to put that image in a bank. `HmaService.addContentToBank` exists but only the CLI seeder uses it; there's no action type, mutation, REST route or Review Console button. Apps build a custom action whose webhook handler calls HMA's `POST /c/bank/<name>/content` itself, which needs HMA credentials and network access in the app and duplicates Coop's bank model.

## Evidence

- `server/services/hmaService/index.ts:1127`: `addContentToBank`, used only by the CLIP bank seeder (`server/bin/seedClipBankLib.ts:94`).
- Photos example (G3): "remove and ban" is a custom action whose handler calls HMA directly; re-uploads are blocked only after HMA's index refresh (R10).

## Proposed fix

- A built-in action type `ADD_TO_BANK` (alongside `ENQUEUE_TO_MRT` etc.) with a configured target bank. When executed on an item, Coop hashes each image field (as `addHashesToImageFields` does) and adds the media or hashes to the bank through `addContentToBank`, recording the item id and policy as bank-content metadata.
- Combine with a custom action in one decision (e.g. "Remove and ban" = webhook + add to bank).
- Show it in the action list and the Review Console like other actions; log it in action executions.

## Why it matters for SDK integrations

"Ban this image everywhere" is a standard moderator action. Keeping it inside Coop means the app needs no HMA access, the bank stays the single source of truth that Coop's rules already read, and the audit log shows who banked what.
