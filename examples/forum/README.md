# Forum example (App A): user reporting with Coop

A small community forum (Express 5 + server-rendered HTML + Postgres through
Kysely)
integrated with [Coop](https://github.com/roostorg/coop) through the `@tskit/*`
packages in this repo:

- users sign up, post, comment, and **report** posts, comments and users
  (`<ts-report-button>`); reports go to Coop's review queue with thread and
  author context;
- moderator decisions in Coop's review console come back as signed webhooks
  (`/tskit/webhook`): remove content, suspend user, warn user, or ignore; the
  forum's effect handlers (`src/trust-safety.js`) apply them, and reporters and
  authors get in-app notifications (`<ts-notifications>`, `<ts-my-reports>`);
- **appeals** of removals/suspensions (`<ts-appeal-form>` on `/account`) go to
  Coop's appeals queue and the decision comes back (restore or uphold);
- every new/edited/deleted post, comment and user is sent to Coop
  (`syncToCoop` in `src/trust-safety.js`, one call site for every write path), and a Coop **proactive rule** auto-removes posts/comments
  containing a scam phrase.

The Coop setup (item types, policies, actions, rule, queues, callbacks) is
declared in `tskit.config.js` and applied by `tskit sync`.

`INTEGRATION_LOG.md` and `FINDINGS.md` record the original direct integration
the library was designed from.

## Run it

Prerequisites: Node 24, pnpm, Coop running locally (API :8080, UI :3000,
item-processing worker), with `ALLOW_USER_INPUT_LOCALHOST_URIS=true`. The forum
keeps its data in its own database, `tskit_forum`, on the Postgres that Coop's
compose file starts (`DATABASE_URL`, default
`postgres://postgres:postgres123@localhost:5432/tskit_forum`); Coop's databases
are not touched. Startup creates the database and the forum's tables if
needed, applies the tskit migrations, and waits for `ts.ready()`.

```bash
# From the repo root: installs the workspace and builds the @tskit packages.
pnpm install && pnpm build
cd examples/forum

# 1. Once: create a Coop org + admin (prints an API key once).
(cd ~/coop/server && node --env-file-if-exists=.env ./build/bin/create-org-and-user.js \
  --name "Forum Example" --email forum-admin@example.com --website http://localhost:4100 \
  --firstName Forum --lastName Admin --password '<password>')
cp .env.example .env   # fill in COOP_API_KEY and COOP_ADMIN_PASSWORD

# 2. Create/adopt the Coop config; writes .tskit/state.json. Idempotent.
pnpm sync              # shows the plan
pnpm sync --yes        # applies it
pnpm exec tskit doctor --db postgres://postgres:postgres123@localhost:5432/tskit_forum
                       # checks Coop, the key, the webhook endpoint, pending syncs

# 3. Run the forum on http://localhost:4100 (Coop's webhooks call this port).
pnpm start
```

Moderate at http://localhost:3000 (log in as the org admin) → Review Console.

## Tests

End-to-end against the real app and the real Coop (no mocks). The moderator
side drives Coop's real review console in Chromium (`Moderator` from
`@tskit/testing`).

```bash
pnpm exec tskit-install-browser   # Chromium + (if needed) user-space libs/fonts
pnpm test:e2e                     # starts the app on :4100 and :4101 with a fresh DB
```

Needs `pnpm sync --yes` to have run once, and ports 4100 and 4101 free. The
run resets the database `tskit_forum_e2e` (`scripts/reset-db.js` refuses names
that don't start with `tskit_`). A second forum process on :4101 shares that
database: one test posts, reports and appeals through it while Coop's webhooks
go to :4100, so the two instances share pending syncs, reports and the ledger.

**Use a Coop org dedicated to this example.** The suite changes shared state:
the global setup calls `Moderator.resetQueues()`, which deletes every job in
every review queue of the org, and every run adds users, posts, reports,
appeals and decisions to the org's history in Coop.

## Layout

| Path | What |
| --- | --- |
| `tskit.config.js` | Entities, policies, actions, rule, queues: the Coop setup |
| `src/trust-safety.js` | Loaders, report context and effect handlers for `@tskit/core` |
| `src/server.js` | Express app: auth, posts/comments; mounts `tskitRouter` |
| `src/db.js` | Postgres connection and app tables (`tskit migrate` adds the `tskit_*` tables) |
| `scripts/reset-db.js` | Drops and recreates a `tskit_*` database (E2E) |
| `src/views.js` | HTML templates using `@tskit/ui` |
| `tests/` | Playwright E2E |
