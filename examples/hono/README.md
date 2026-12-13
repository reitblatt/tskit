# Hono example

The reference app (`../shared/SPEC.md`) on [Hono](https://hono.dev) with `@hono/node-server`,
[Drizzle ORM](https://orm.drizzle.team) and SQLite (`node:sqlite`), with tskit's poller sending
items, reports and appeals to Coop. It runs on http://localhost:4150 with the database
`.data/app.sqlite`.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm start                                 # http://localhost:4150
```

Moderate at http://localhost:3000 as the org admin (`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in
`.env`) → Review Console. `pnpm exec tskit doctor --db .data/app.sqlite` checks the setup.

One process owns the database: SQLite has one writer, and the app holds a single connection. With
`RUN_WORKER=0` the process doesn't run tskit's poller, so nothing reaches Coop until a process
that does starts.

## Test

```bash
pnpm test:e2e   # waits while another example's suite runs
```

The shared suite (`../shared/e2e`) against this app on :4150 with a fresh `.data/e2e` (database and
media). The two-instance test is skipped: there is no second process on a SQLite file. It empties
this example's Coop review queues and adds to its org's history and HMA banks.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('hono')`: the Coop setup shared by all examples |
| `src/trust-safety.js` | loaders, relations, `canReport` and effects for `createTrustSafety`; signed media URLs and `hmaMedia`; `syncToCoop`, the one place writes queue a sync (`ts.enqueueSync(ref, { tx })`, in their transaction) |
| `src/db.js` | the SQLite connection shared by Drizzle and tskit: `db.transaction`, and tskit's storage (`sqlStorage` with an executor over the same connection, so `{ tx }` joins the app's transaction) |
| `src/server.js` | `/tskit/*`: `createFetchHandler` (webhook, JSON API) and `createUiServer` (the UI bundle) on `c.req.raw`, with the session user from `c`; routes; the suspension check (`ts.isActive`); the upload gate (`ts.media.check`) in `POST /posts`; `/media/:file`; the debug route; migrations, `ts.ready()` and shutdown |
| `src/views.js` | pages with Hono's `html` helper; `@tskit/ui` helpers and elements |
| `src/schema.js` | the app's tables (Drizzle schema, and the same as SQL) |

## Hono and Drizzle specifics

- Hono hands handlers a Web `Request` (`c.req.raw`), so tskit's Fetch handler takes it as it is; no
  body parser runs unless a handler asks. The app's own body limits are `hono/body-limit`.
- Sessions are Hono's signed cookies (`hono/cookie`); pages render through `c.setRenderer` /
  `c.render`; multipart uploads are `c.req.parseBody()` (a Web `File`).
- Drizzle runs on its `sqlite-proxy` driver over one `node:sqlite` connection (no native build).
  Drizzle's `better-sqlite3` driver needs a native build, and its transactions are synchronous, so
  they can't `await ts.enqueueSync(ref, { tx })`. `src/db.js` queues queries behind open
  transactions, so a request's query never runs inside another request's transaction.
- The tables are created from SQL in `src/schema.js` on startup; Drizzle Kit (esbuild, an install
  script) isn't a dependency.
