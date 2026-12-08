# R2: API-key access to the rest of the configuration, the signing key and decision history

- **Target repo:** roostorg/coop
- **Title:** `Expose rules, queues, banks, callbacks and the webhook signing key through the API-key REST API`
- **Existing work (reference, don't duplicate):** #1063 (Add API key permissions, implementation in open PR #1484); #385 (Import and Export of Policies and Item Types, addressed by open PR #1275, which adds REST create/update for policies, item types and custom actions behind a `config:write` grant). This issue covers what those leave out. If maintainers prefer, post it as a comment on #1063 instead of a new issue.

## Problem

An app that wants to provision Coop from code (config as code, CI, an SDK's `sync` command) has to log in to GraphQL with a human admin's email and password and carry a session cookie. The API key is rejected for everything except ingestion and a few read endpoints. Once #1275 and #1484 land, policies, item types and custom actions are covered, but these still need a session:

- rules (`createContentRule` and friends), routing rules
- manual review queues (and which one is the default)
- hash banks
- appeal settings (`updateAppealSettings`, `updateHasAppealsEnabled`), the Ignore callback URL (`updateIgnoreCallbackUrl`)
- user strike thresholds (`setAllUserStrikeThresholds`)
- the webhook signature verification key (`myOrg { publicSigningKey }`, MANAGE_ORG only)
- decision history (`getRecentDecisions`, `GET /api/v1/moderation_activity/export`)

## Evidence

- `{ myOrg { publicSigningKey } }` sent with `X-API-KEY` returns `UNAUTHENTICATED "No user in context."` (forum example, finding C2).
- `GET /api/v1/moderation_activity/export` with an API key returns 401 (forum C2).
- `server/graphql/modules/org.ts:519-530`: `publicSigningKey` requires a user session with MANAGE_ORG.
- Forum and photos example apps each wrote ~300 lines of GraphQL session login and name-based upserts (`setup-coop.js` 264 and 320 lines) before their first report.

## Proposed fix

1. Extend the #1275 REST surface, under the #1484 grants, to rules, queues (with an explicit `isDefault`), banks, appeal settings, the Ignore callback and strike thresholds.
2. `GET /api/v1/signing-key` (or `/.well-known/coop-webhook-keys`) returning the current public key as PEM and JWK, with a key id, readable with a `config:read` grant. This also prepares for key rotation and #1681 (algorithm migration).
3. `GET /api/v1/decisions?since=<cursor>` with an `actions:read`-style grant, returning decisions and the webhooks they produced, so an app can reconcile after an outage (complements R1).
4. Allow `http://localhost` callback URLs when an env flag such as `ALLOW_LOCALHOST_CALLBACK_URLS` is set, for local development (#1275 rejects them by default).

## Why it matters for SDK integrations

A drop-in SDK's first step is "declare your policies, actions, rules and queues, run `sync`". Today that step needs an admin password in the app's environment, which is worse than a scoped API key on every axis. The signing key is the one secret every receiver needs, and fetching it should not need a human account. Reconciliation is the only full answer to lost webhooks.
