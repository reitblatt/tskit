# Koa example

The reference app (`../shared/SPEC.md`) on Koa 3 with `@koa/router`, `@koa/bodyparser` and
`@koa/multer`, Knex on Postgres, and [graphile-worker](https://worker.graphile.org) for sending
items to Coop. It runs on http://localhost:4190 with the database `tskit_koa` (graphile-worker's
schema lives in it too).

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm start                                 # http://localhost:4190
```

Moderate at http://localhost:3000 as the org admin (`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in
`.env`) → Review Console.

Each process runs the graphile-worker sync task and tskit's poller (reports, appeals) unless
`RUN_WORKER=0`: run web processes that way beside one worker process.

graphile-worker (MIT) brings `argparse` (Python-2.0 license, a permissive license) through
`cosmiconfig` → `js-yaml`.

## Test

```bash
flock ~/tskit-notes/framework-examples/e2e.lock pnpm test:e2e
```

The shared suite (`../shared/e2e`) against this app on :4190 and a web-only second instance on
:4191, with a fresh `tskit_koa_e2e` database and `.data/e2e`.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('koa')`: the Coop setup shared by all examples |
| `src/tskit-routes.js` | the `/tskit` router: webhook (raw body read from `ctx.req`), JSON API (`ts.http.handle`, 64 kB JSON bodies), UI bundle (`@koa/send` from `uiDir`); mounted before the app's body parser |
| `src/db.js` | Knex, and `knexExecutor`: `sqlStorage`'s executor on Knex, so `{ tx }` is a Knex transaction |
| `src/trust-safety.js` | loaders, relations, `canReport` and effects for `createTrustSafety`; signed media URLs and `hmaMedia`; `syncToCoop` (the one place writes queue a sync: `graphile_worker.add_job` in the write's Knex transaction) and the worker task (`ts.syncItem`) |
| `src/server.js` | sessions (a signed cookie with `app.keys`), the per-request account state (`ts.me`, read once and used for the suspension gate and the page), the upload gate (`ts.media.check`) in `POST /posts`, `/media/:file`, the debug route; migrations, `ts.ready()` and shutdown |
| `src/views.js` | `@tskit/ui` helpers and elements in the pages |
| `migrations/` | the app's tables as a Knex migration (tskit's come from `ts.storage.migrate()`) |
