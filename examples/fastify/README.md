# Fastify example

The reference app (`../shared/SPEC.md`) on Fastify 5 with
[`@fastify/postgres`](https://github.com/fastify/fastify-postgres) (node-postgres, plain SQL), with
`@tskit/fastify` for the `/tskit` routes.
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
pnpm test:e2e   # waits while another example's suite runs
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
| `src/routes.js` | the pages; the upload gate (`ts.media.check`) in `POST /posts`; `/media/:file`; the debug route |
| `src/app.js` | `tskitPlugin` (`@tskit/fastify`) at `/tskit`, with `request.user` as the user |
| `src/auth.js` | signed-cookie sessions (`@fastify/cookie`), `requireUser` and `requireActive` (`@tskit/fastify`) preHandlers |
| `src/db.js` | `@fastify/postgres`, the app's tables (tskit's come from `ts.storage.migrate()`), `app.transact()` |
| `src/views.js` | `@tskit/ui` helpers and elements in the pages |

## Fastify specifics

- tskit's `{ tx }` must be a transaction handle, and a node-postgres client doesn't know whether it
  is in one, so `app.transact()` wraps `app.pg.transact()` and remembers its clients; the executor's
  `isTransaction` asks it. Write paths use `app.transact()`, not `app.pg.transact()`.
- `tskitPlugin` is encapsulated: it turns off Fastify's body parsing only for its own routes, so the
  rest of the app keeps Fastify's.
