# Express example

The reference app (`../shared/SPEC.md`) on Express 5, Kysely, Postgres and
[pg-boss](https://github.com/timgit/pg-boss), with `@tskit/express` for the `/tskit` routes. It runs
on http://localhost:4100 with the database `tskit_express`.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm start                                 # http://localhost:4100
```

Moderate at http://localhost:3000 as the org admin (`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in
`.env`) → Review Console. `pnpm exec tskit doctor --db postgres://postgres:postgres123@localhost:5432/tskit_express`
checks the setup.

Each process runs the pg-boss sync worker and tskit's poller (reports, appeals) unless
`RUN_WORKER=0`: run web processes that way beside one worker process.

pg-boss (MIT) is a dependency of this example only. It also brings `@opentelemetry/api` into the
workspace lockfile, which vitest then resolves as its optional peer; the `@tskit` packages depend on
neither.

## Test

```bash
flock ~/tskit-notes/framework-examples/e2e.lock pnpm test:e2e
```

The shared suite (`../shared/e2e`) against this app on :4100 and a web-only second instance on
:4101, with a fresh `tskit_express_e2e` database and `.data/e2e`. It empties this example's Coop
review queues and adds to its org's history and HMA banks.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('express')`: the Coop setup shared by all examples |
| `src/trust-safety.js` | loaders, relations, `canReport` and effects for `createTrustSafety`; `kyselyStorage`; signed media URLs and `hmaMedia`; the pg-boss queue: `syncToCoop` (the one place writes queue a sync, in their transaction) and its worker (`ts.syncItem`) |
| `src/server.js` | `tskitRouter` (webhook, JSON API, UI bundle) before any body parser; `requireActive`; the upload gate (`ts.media.check`) in `POST /posts`; `/media/:file`; the debug route; migrations, `ts.ready()` and shutdown |
| `src/views.js` | `@tskit/ui` helpers and elements in the pages |
| `src/db.js` | the app's tables (tskit's come from `ts.storage.migrate()`) |
