# Nuxt example

The reference app (`../shared/SPEC.md`) on Nuxt 4 (Nitro, node-server preset), Prisma 7 and
Postgres, with tskit's poller in a Nitro plugin. It runs on http://localhost:4170 with the database
`tskit_nuxt`.

Prisma is used directly (the `prisma-client` generator and the `@prisma/adapter-pg` driver adapter),
as Prisma's own Nuxt guide does: the `@prisma/nuxt` module is deprecated and requires Prisma 6 and
Nuxt 3.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm run build                             # prisma generate && nuxt build
pnpm start                                 # prisma migrate deploy, then .output/server: http://localhost:4170
```

`pnpm dev` runs `nuxt dev` instead. Moderate at http://localhost:3000 as the org admin
(`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in `.env`) → Review Console.
`pnpm exec tskit doctor --db postgres://postgres:postgres123@localhost:5432/tskit_nuxt` checks the
setup (tskit's tables are in the `tskit` schema).

Each process runs tskit's poller (items, reports, appeals) unless `RUN_WORKER=0`: run web processes
that way beside one worker process.

## Test

```bash
flock ~/tskit-notes/framework-examples/e2e.lock pnpm test:e2e
```

The shared suite (`../shared/e2e`) against a production build on :4170 and a web-only second
instance on :4171, with a fresh `tskit_nuxt_e2e` database and `.data/e2e`. It empties this
example's Coop review queues and adds to its org's history and HMA banks.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('nuxt')`: the Coop setup shared by all examples |
| `server/utils/db.ts` | Prisma Client, and `prismaExecutor`: tskit's `sqlStorage` over Prisma (`$queryRawUnsafe` on the transaction client, so `{ tx }` joins a `prisma.$transaction`) |
| `server/utils/trust-safety.ts` | loaders, relations, `canReport` and effects for `createTrustSafety`; `syncToCoop` (the one place writes queue a sync: `ts.enqueueSync(ref, { tx })` in their transaction); `hmaMedia`; `useTrustSafety()` |
| `server/plugins/tskit.ts` | starts tskit (migrations, `ts.ready()`, the poller) and closes it on Nitro's `close` hook |
| `server/routes/tskit/` | `webhook.post.ts` (raw body → `ts.handleWebhook`) and `api/[...path].ts` (`ts.http.handle`); `/tskit/ui/*` is `uiDir` as Nitro public assets (`nuxt.config.ts`) |
| `server/routes/posts.post.ts` | the upload gate (`ts.media.check`) |
| `server/utils/session.ts` | h3 sealed-cookie sessions; `requireActive` (`ts.isActive`) |
| `server/api/session.get.ts` | `ts.me()`: one read of the account state per page, shared by the layout and the page |
| `server/routes/media/[file].get.ts` | signed media URLs for Coop, HMA and moderators |
| `server/routes/_debug/` | the E2E debug route |
| `app/components/*.server.vue` | `@tskit/ui` HTML helpers, rendered on the server only (the package's entry imports `node:url`, which the browser build can't load); pages use the `<ts-*>` elements directly |

The app's tables are Prisma models (`prisma/schema.prisma`, migrations in `prisma/migrations`);
tskit's come from `ts.storage.migrate()` in its own `tskit` schema, which Prisma Migrate leaves alone.
