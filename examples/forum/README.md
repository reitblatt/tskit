# Forum example (App A): user reporting with Coop

A small community forum (Express 5 + server-rendered HTML + `node:sqlite`)
integrated **directly** with [Coop](https://github.com/roostorg/coop), without
a shared library:

- users sign up, post, comment, and **report** posts, comments and users;
- reports go to Coop's review queue (`POST /api/v1/report`), with thread and
  author context;
- moderator decisions in Coop's review console come back as signed webhooks:
  remove content, suspend user, warn user, or ignore; reporters and authors
  get in-app notifications;
- **appeals** of removals/suspensions go to Coop's appeals queue
  (`POST /api/v1/report/appeal`) and the decision comes back (restore or uphold);
- every new/edited/deleted post, comment and user is sent to
  `POST /api/v1/items/async`, and a Coop **proactive rule** auto-removes
  posts/comments containing a scam phrase.

Read `INTEGRATION_LOG.md` (what it took, as it happened) and `FINDINGS.md`
(summary for designing the library).

## Run it

Prerequisites: Node 24, pnpm, Coop running locally (API :8080, UI :3000,
item-processing worker), with `ALLOW_USER_INPUT_LOCALHOST_URIS=true`.

```bash
cd examples/forum
pnpm install --ignore-workspace

# 1. Once: create a Coop org + admin (prints an API key once).
(cd ~/coop/server && node --env-file-if-exists=.env ./build/bin/create-org-and-user.js \
  --name "Forum Example" --email forum-admin@example.com --website http://localhost:4100 \
  --firstName Forum --lastName Admin --password '<password>')
cp .env.example .env   # fill in COOP_API_KEY, COOP_ADMIN_PASSWORD, COOP_ORG_ID

# 2. Provision item types, policies, actions (webhooks), rule, queues,
#    appeal + ignore callbacks; writes .data/coop.json. Idempotent.
pnpm setup:coop

# 3. Run the forum on http://localhost:4100 (Coop's webhooks call this port).
pnpm start
```

Moderate at http://localhost:3000 (log in as the org admin) → Review Console.

## Tests

End-to-end against the real app and the real Coop (no mocks). The moderator
side drives Coop's real review console in Chromium.

```bash
./scripts/install-browser.sh   # Chromium + (if needed) user-space libs/fonts
pnpm test:e2e                  # starts the app on :4100 with a fresh DB
```

Needs `pnpm setup:coop` to have run once, and port 4100 free.

## Layout

| Path | What |
| --- | --- |
| `src/server.js` | Express app: auth, posts/comments, reporting, appeals, notifications |
| `src/db.js` | SQLite schema (app + T&S tables: reports, moderation_actions, appeals, notifications, coop_outbox, webhook_events) |
| `src/views.js` | HTML templates |
| `src/moderation.js` | Applies Coop decisions in the app, notifies reporters/authors |
| `src/coop/client.js` | Coop REST client (items, report, appeal) |
| `src/coop/outbox.js` | Durable, retried delivery to Coop |
| `src/coop/mapping.js` | Forum entities -> Coop items |
| `src/coop/submissions.js` | Report/appeal payload builders (with context) |
| `src/coop/webhooks.js` | Signed webhook receiver (verify, dedupe, dispatch) |
| `src/coop/config-spec.js` | Declarative Coop config the app needs |
| `scripts/setup-coop.js` | Idempotent provisioning through Coop's GraphQL admin API |
| `tests/` | Playwright E2E + Coop moderator helpers |
