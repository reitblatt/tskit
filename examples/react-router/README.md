# React Router example

The reference app (`../shared/SPEC.md`) on React Router 7 in framework mode, with Drizzle ORM on
Postgres (node-postgres) and tskit's poller for delivery to Coop. The server is the one React
Router's `node-postgres` template uses: Express serving the client build and
`@react-router/express`'s request handler. It runs on http://localhost:4180 with the database
`tskit_react_router`.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm run build && pnpm start               # http://localhost:4180 (production build)
pnpm dev                                   # or: Vite's dev server, same port
```

Moderate at http://localhost:3000 as the org admin (`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in
`.env`) → Review Console. `pnpm exec tskit doctor --db postgres://postgres:postgres123@localhost:5432/tskit_react_router`
checks the setup.

Each process runs tskit's poller (items, reports, appeals) unless `RUN_WORKER=0`.

The app's tables are `database/schema.ts`; after changing it, `pnpm db:generate` writes the
migration into `drizzle/`, and the server applies pending migrations at startup. `pnpm typecheck`
generates React Router's route types and runs `tsc`.

## Test

```bash
pnpm test:e2e   # waits while another example's suite runs
```

The shared suite (`../shared/e2e`) against a fresh production build on :4180 and a web-only second
instance on :4181, with a fresh `tskit_react_router_e2e` database and `.data/e2e`. It empties this
example's Coop review queues and adds to its org's history and HMA banks.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('react-router')`: the Coop setup shared by all examples |
| `app/.server/trust-safety.ts` | loaders, relations, `canReport` and effects for `createTrustSafety`; signed media URLs and `hmaMedia`; `syncToCoop`, the one place writes queue a sync (`ts.enqueueSync(ref, { tx })` in their Drizzle transaction) |
| `app/.server/tskit-storage.ts` | `sqlStorage` over Drizzle: tskit's SQL runs through `db.execute()` / `tx.execute()`, its transactions are `db.transaction()`, and `{ tx }` is a Drizzle transaction (`instanceof PgTransaction`) |
| `app/.server/services.ts` | startup: database and migrations, `ts.storage.migrate()`, `ts.ready()`, the cookie session storage; `close()` for shutdown |
| `app/root.tsx` | middleware: the session user and one `ts.me()` per request on the router context; the layout's banner (`suspendedBannerHtml`) and unread count |
| `app/.server/http.ts` | `requireActive` (`ts.isActive`), body limits for the app's forms |
| `app/routes/posts.ts` | `POST /posts`: the upload gate (`ts.media.check`) |
| `app/routes/tskit.ts` | the resource route for `/tskit/webhook`, `/tskit/api/*` and `/tskit/ui/*`: `services.tskit` (`createFetchHandler`: the webhook with the raw body, the JSON API as the root middleware's session user) and `createUiServer` (the elements bundle) |
| `app/routes/media.ts`, `debug-item.ts` | `/media/:file` (signed URLs) and the E2E debug route |
| `server.js` | listening, and SIGTERM/SIGINT: stop accepting requests, then `ts.close()` |

`@tskit/ui`'s helpers import `node:url`, so they run in loaders only: loaders render the
fragments (`reportButtonHtml`, `elementHtml`, ...) and components insert them with
`dangerouslySetInnerHTML` (`app/components/raw-html.tsx`).
