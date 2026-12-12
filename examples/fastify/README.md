# Fastify example

The reference app (`../shared/SPEC.md`) on Fastify 5 with
[`@fastify/postgres`](https://github.com/fastify/fastify-postgres) (node-postgres, plain SQL).
Items reach Coop through tskit's poller: each write calls `ts.enqueueSync(ref, { tx })` in its
transaction. It runs on http://localhost:4110 with the database `tskit_fastify`.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm start                                 # http://localhost:4110
```

Moderate at http://localhost:3000 as the org admin (`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in
`.env`) → Review Console. `pnpm exec tskit doctor --db postgres://postgres:postgres123@localhost:5432/tskit_fastify`
checks the setup.

Each process runs tskit's poller (items, reports, appeals) unless `RUN_WORKER=0`: run web processes
that way beside one worker process. Logs are Fastify's (pino) JSON; `LOG_LEVEL=debug` adds a line
per request.

## Test

```bash
flock ~/tskit-notes/framework-examples/e2e.lock pnpm test:e2e
```

The shared suite (`../shared/e2e`) against this app on :4110 and a web-only second instance on
:4111, with a fresh `tskit_fastify_e2e` database and `.data/e2e`. It empties this example's Coop
review queues and adds to its org's history and HMA banks.

## Where tskit is wired

The app is a set of Fastify plugins, registered in `src/app.js` in dependency order.

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('fastify')`: the Coop setup shared by all examples |
| `src/trust-safety.js` | plugin decorating `app.ts`: loaders, relations, `canReport` and effects for `createTrustSafety`; `sqlStorage` over `@fastify/postgres` (the executor); signed media URLs and `hmaMedia`; `app.syncToCoop(tx, ref)`, the one place writes queue a sync (`ts.enqueueSync`); `ts.close()` on close |
| `src/tskit.js` | `/tskit`: the webhook in a scope whose only body parser keeps the raw bytes, `/tskit/api/*` through `ts.http.handle()`, the `@tskit/ui` bundle from `uiDir` |
| `src/routes.js` | the pages; the upload gate (`ts.media.check`) in `POST /posts`; `/media/:file`; the debug route |
| `src/auth.js` | signed-cookie sessions (`@fastify/cookie`), `requireUser` and `requireActive` (`ts.isActive`) preHandlers |
| `src/db.js` | `@fastify/postgres`, the app's tables (tskit's come from `ts.storage.migrate()`), `app.transact()` |
| `src/views.js` | `@tskit/ui` helpers and elements in the pages |

## Fastify specifics

- tskit's `{ tx }` must be a transaction handle, and a node-postgres client doesn't know whether it
  is in one, so `app.transact()` wraps `app.pg.transact()` and remembers its clients; the executor's
  `isTransaction` asks it. Write paths use `app.transact()`, not `app.pg.transact()`.
- Content-type parsers are scoped to a plugin: the webhook's scope removes them all and adds one
  that hands over the body as a Buffer, so the rest of the app keeps Fastify's JSON parsing.
- The UI bundle is served by a small route rather than `@fastify/static`, whose `glob` dependency
  tree is BlueOak-1.0.0 licensed.
