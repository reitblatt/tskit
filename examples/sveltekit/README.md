# SvelteKit example

The reference app (`../shared/SPEC.md`) on SvelteKit 3 (adapter-node), Svelte 5, Drizzle ORM on
Postgres (node-postgres), with tskit's poller sending items, reports and appeals to Coop. It runs
on http://localhost:4160 with the database `tskit_sveltekit`.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm build && pnpm start                   # vite build (adapter-node), then http://localhost:4160
pnpm dev                                   # or the Vite dev server on the same port
```

`start.js` loads `.env` and sets adapter-node's `PORT`, `ORIGIN` (`APP_URL`: SvelteKit's CSRF check
compares form posts' `Origin` with it) and `BODY_SIZE_LIMIT` (image uploads; Coop's webhook needs
1 MB) unless they are set.

Moderate at http://localhost:3000 as the org admin (`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in
`.env`) → Review Console. `pnpm exec tskit doctor --db postgres://postgres:postgres123@localhost:5432/tskit_sveltekit`
checks the setup.

Each process runs tskit's poller unless `RUN_WORKER=0`: run web processes that way beside one
process with the poller.

## Test

```bash
pnpm test:e2e   # waits while another example's suite runs
```

The shared suite (`../shared/e2e`) against a production build (`vite build`, run once per suite)
on :4160 and a web-only second instance on :4161, with a fresh `tskit_sveltekit_e2e` database and
`.data/e2e`. It empties this example's Coop review queues and adds to its org's history and HMA banks.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('sveltekit')`: the Coop setup shared by all examples |
| `src/hooks.server.js` | `init`: database, tables, `ts.storage.migrate()`, `ts.ready()` before the server listens; `ts.close()` on adapter-node's `sveltekit:shutdown`; `handle`: the session user in `locals.user`, then `tskitHandle` (`@tskit/sveltekit`): the webhook with the raw body, the JSON API as `locals.user`, the `@tskit/ui` bundle |
| `src/lib/server/trust-safety.js` | `drizzleExecutor` (tskit's `sqlStorage` on Drizzle, below); loaders, relations, `canReport` and effects; signed media URLs and `hmaMedia`; `syncToCoop`, the one place writes queue a sync (`ts.enqueueSync(ref, { tx })`) |
| `src/lib/server/app.js` | starts the services: `createMediaSigner`, `makeTrustSafety` with the poller unless `RUN_WORKER=0` |
| `src/lib/server/guards.js` | `requireActive`: sign-in, then `@tskit/sveltekit`'s `requireActive` (suspended → 403) |
| `src/routes/posts/+server.js` | the upload gate (`ts.media.check`) in `POST /posts` |
| `src/routes/media/[file]/+server.js` | signed media for Coop, HMA and moderators |
| `src/routes/**/*.svelte` | `@tskit/ui` helpers and elements in the pages (`{@html}`) |
| `src/routes/_debug/items/[entity]/[id]/+server.js` | the E2E debug route |

## Drizzle and tskit's `{ tx }`

tskit's storage is `sqlStorage(drizzleExecutor(db))`: tskit generates the SQL, and the executor runs
it through Drizzle. Every write that changes what Coop sees runs in `db.transaction(async (tx) => …)`
and calls `ts.enqueueSync(ref, { tx })` with Drizzle's transaction object:

- `query(text, params, { tx })` turns tskit's `$n` placeholders into a Drizzle `sql` object
  (`sql.raw` for the text, `sql.param` for the values) and runs `(tx ?? db).execute(...)`, so with
  `{ tx }` the statement runs on the connection Drizzle holds for that transaction and commits or
  rolls back with the app's write.
- `isTransaction(handle)` is `is(handle, PgTransaction)`: Drizzle transaction objects (savepoints
  included) are transactions, `db` is not, so passing `db` as `tx` throws.
- `transaction(fn)` is `db.transaction(fn, { isolationLevel: 'read committed' })`: tskit's own
  transactions are Drizzle transactions too, so loaders and hooks query their `{ tx }` with the
  query builder (`(tx ?? db).select()…`).
- `isRetryable` reads the Postgres code from Drizzle's `DrizzleQueryError.cause`.

## SvelteKit specifics

- Pages are `+page.server.js` loads and `+page.svelte` components; signup, login and edit are form
  actions (`fail(400 | 401 | 409)` re-renders the form). The SPEC's other POST routes (`/posts`,
  `/logout`, deletes, comments) post from forms on other pages and redirect, so they are
  `+server.js` endpoints.
- `csr = false` (root layout): the pages are server-rendered without client-side routing. The
  interactive parts are `@tskit/ui`'s Web Components; its HTML helpers are server-only (the package
  entry imports `node:url`), so the components can't run in the browser.
- No body parsing to opt out of: endpoints read `request.formData()` themselves, and
  `tskitHandle` gets `event.request` with the raw bytes.
- SvelteKit's CSRF check runs before `handle`: form posts whose `Origin` isn't `ORIGIN` get its 403.
  tskit's routes take JSON, which it lets through (`packages/README.md`, SvelteKit).
- Tables come from `CREATE TABLE IF NOT EXISTS` at startup (`src/lib/server/db/schema.js`, next to
  the Drizzle schema). `drizzle-kit` isn't used: it would add esbuild (an install script) and a
  deprecated loader to the workspace.
- Server code reads `process.env` (the shared tskit config does); `start.js` and `vite.config.js`
  load `.env`.
