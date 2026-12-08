# Integration log: Forum (App A) <-> ROOST Coop

Written as I go. Tags: `[glue]` code I had to write that a library would own,
`[pain]` friction, `[gap:coop]` / `[gap:docs]` gaps in ROOST tools/docs,
`[decision]` a choice I made, `[time]` notable time sink. Effort is rough
wall-clock for me (an agent that reads code fast; a human would be slower).

## 0. Orientation (~20 min)

- `[decision]` Stack: Express 5 + server-rendered HTML (template literals),
  SQLite via Node 24's built-in `node:sqlite` (no native deps), Playwright for
  E2E. Only two runtime deps (`express`) / one dev dep (`@playwright/test`).
- Read `~/coop/docs/api/*.md`, `docs/user/{concepts,reports,appeals,review-console,administration}.md`,
  `docs/development/api-auth.md`, then the actual route code
  (`server/routes/reporting/*.ts`, `server/rule_engine/ActionPublisher.ts`,
  `server/iocContainer/index.ts` decision callbacks) because the docs left
  questions open (see below).
- `[gap:docs]` `docs/api/errors.md` says report submissions return `204 No Content`;
  `docs/api/report.md` and the code (`submitReport.ts`: `res.status(201).json({reportId})`)
  say `201` + `{reportId}`. Appeals do return 204.
- `[gap:docs]` `docs/api/partial-items.md` shows `Coop-Signature: t=1234567890,v1=5f7d8e9...`
  (Stripe-style, with timestamp). The real header (`services/networkingService/index.ts`)
  is a bare base64 RSASSA-PKCS1-v1_5/SHA-256 signature of the body, no timestamp.
- `[gap:coop]` Webhook signatures have **no timestamp / nonce / delivery id**, so a
  captured request can be replayed forever (until key rotation). The app has to
  build its own replay/duplicate protection (I dedupe on a hash of the body; see §Webhooks).
- `[gap:coop]` If signing fails (e.g. org has no signing keys) Coop *silently
  sends the request unsigned* (`networkingService/index.ts` "Swallow exception and
  don't attach a signature header"). Receivers must therefore treat a missing
  header as a hard failure, never "optional".
- `[gap:coop]` Action webhook "retries" (`ActionPublisher.ts` `withRetries({maxRetries:5, initialTimeMsBetweenRetries:5, maxTimeMsBetweenRetries:500})`)
  are in-process and span ~2.5 s total. Docs say "retried up to five times with
  exponential backoff", which is technically true but implies durable delivery.
  If the app is down for a deploy (> a few seconds) the moderator's decision is
  **lost** (only logged as a failed action execution). A 4xx is treated as final
  (no retry). The ignore callback has no retry and no status check at all; the
  appeal callback throws on non-2xx but also isn't retried durably.
- `[gap:coop]` Report enqueue into the review queue happens *after* the 201 is sent
  (`submitReport.ts`), and enqueue failures are swallowed with `console.error`
  (e.g. "no default queue"). A 201 therefore does not mean the report reached a
  moderator. The app can't detect this.

## 1. Coop org + auth (~10 min)

- Created org **Forum Example** / admin `forum-admin@example.com` with
  `node ./build/bin/create-org-and-user.js`. It prints the org id + one API key
  once. I wrote them to `examples/forum/.env` (gitignored).
- `[pain]` Two different auth systems: the REST API uses `X-API-KEY`, but
  *everything needed to configure an org* (item types, actions, policies,
  queues, routing rules, appeal settings, ignore callback, reading the webhook
  public key) is GraphQL-only and needs a **user session cookie** (`login`
  mutation -> `connect.sid`). API keys are rejected on those resolvers. So a
  setup script must hold a human admin's password. `[gap:coop]` no API-key (or
  service-account) access to config; no REST config endpoints except read-only
  `GET /item_types`, `/policies`, `/actions`.
- The org comes with a default `User` item type (`isDefaultUserType: true`,
  single optional field `name`) and built-in actions; no queues, no policies.
