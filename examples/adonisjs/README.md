# AdonisJS example

The reference app (`../shared/SPEC.md`) on AdonisJS 7, Lucid, Postgres, Edge templates, session
auth (`@adonisjs/auth`) and `@adonisjs/queue` with its database driver. It runs on
http://localhost:4130 with the database `tskit_adonisjs`.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm dev                                   # node ace serve --watch on http://localhost:4130
pnpm run build && pnpm start               # production: node ace build, then build/bin/server.js
```

Both create the database if missing (`node ace db:create`) and run the Lucid migrations first.
Moderate at http://localhost:3000 as the org admin (`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in
`.env`) → Review Console. `pnpm exec tskit doctor --db postgres://postgres:postgres123@localhost:5432/tskit_adonisjs`
checks the setup.

The production build reads `.env` from this directory (`ENV_PATH=..` in `pnpm start`) and resolves
`DATA_DIR` and `.tskit/state.json` against the working directory: start it from here.

## Test

```bash
pnpm test:e2e   # waits while another example's suite runs
```

The shared suite (`../shared/e2e`) against a production build on :4130 and a web-only second
instance on :4131, with a fresh `tskit_adonisjs_e2e` database and `.data/e2e`. It empties this
example's Coop review queues and adds to its org's history and HMA banks.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('adonisjs')`: the Coop setup shared by all examples |
| `app/trust_safety.ts` | loaders, relations, `canReport` and effects for `createTrustSafety`; signed media URLs and `hmaMedia` |
| `app/services/lucid_storage.ts` | `sqlStorage` over Lucid: raw queries, Lucid transactions as tskit's `{ tx }` |
| `app/jobs/sync_to_coop.ts` | the `SyncToCoop` job (`ts.syncItem`) and `syncToCoop(trx, ref)`, the one place writes queue a sync, in their Lucid transaction |
| `providers/trust_safety_provider.ts` | the `tskit` container binding; `ts.ready()`, tskit's poller and the queue worker in the web process; shutdown |
| `start/routes.ts` | `tskitRoutes` (`@tskit/adonisjs`): `/tskit/webhook`, `/tskit/api/*`, `/tskit/ui/*`; the suspension gate (`requireActive`, with the `Suspended` page) |
| `start/kernel.ts` | `@tskit/adonisjs/bodyparser_middleware`: Adonis's bodyparser on every route but tskit's |
| `app/controllers/media_controller.ts` | `/media/:file`, the signed media URLs |
| `app/controllers/posts_controller.ts` | the upload gate (`ts.media.check`) in `store` |
| `start/view.ts`, `resources/views/` | `@tskit/ui` helpers and elements in the Edge templates |
| `database/migrations/` | the app's tables, the queue's (`KnexQueueSchemaService`) and tskit's (`database/tskit/*.sql` from `tskit migrations sql`) |

## AdonisJS specifics

- **Queue**: `@adonisjs/queue` with the `database` driver, on Lucid's Postgres connection. Each
  write dispatches `SyncToCoop` with `.with(knex(trx.knexClient))`, so the job is a row in the
  write's transaction: saved means it reaches Coop, as with pg-boss. No `.dedup()`: it would skip a
  dispatch while a job for the item runs, and that job may have loaded the item before the write.
- **Worker**: Adonis runs workers with `node ace queue:work`. The E2E suite starts one command per
  instance, so the web process starts the worker itself (the provider), unless `RUN_WORKER=0`.
  tskit's poller (reports, appeals) runs in the same process.
- **Bodies**: `@tskit/adonisjs/bodyparser_middleware` runs Adonis's bodyparser on every route
  but tskit's, which read their own bodies: the webhook's exact bytes (up to 1 MB) for Coop's
  signature, the API's JSON (up to 64 kB). Multipart isn't processed automatically: `POST /posts`
  reads its form after the auth and suspension checks, the image into memory (no temp files), and
  the multipart `limit` aborts larger uploads.
- **Models** extend the schema classes `migration:run` generates in `database/schema.ts` (the
  queue's and tskit's tables are excluded in `config/database.ts`).
- **Sessions**: `@adonisjs/session` cookie store, encrypted with `SESSION_SECRET`, so instances
  that share it share sessions. No CSRF middleware (`@adonisjs/shield`), as in the other examples:
  the `@tskit/ui` elements post JSON to `/tskit/api` and the cookies are `SameSite=Lax`.
