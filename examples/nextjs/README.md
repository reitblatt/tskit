# Next.js example

The reference app (`../shared/SPEC.md`) on Next.js 16 (App Router), Prisma 7 and Postgres. Pages are
server components, forms are server actions, and the `/tskit` routes, the upload and the media
routes are route handlers. Items reach Coop through `ts.enqueueSync(ref, { tx })` in each write's
Prisma transaction and tskit's poller, started in `src/instrumentation.ts`. It runs on
http://localhost:4140 with the database `tskit_nextjs`.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`) and HMA (:9876) running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm build                                 # prisma generate && next build
pnpm start                                 # prisma migrate deploy && next start: http://localhost:4140
```

`pnpm dev` runs `next dev` instead. Moderate at http://localhost:3000 as the org admin
(`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in `.env`) → Review Console.

Each process runs tskit's poller (items, reports, appeals) unless `RUN_WORKER=0`: run web processes
that way beside one worker process.

## Test

```bash
pnpm test:e2e   # waits while another example's suite runs
```

The shared suite (`../shared/e2e`) against a production build on :4140 and a web-only second
instance on :4141, with a fresh `tskit_nextjs_e2e` database and `.data/e2e`. It empties this
example's Coop review queues and adds to its org's history and HMA banks.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('nextjs')`: the Coop setup shared by all examples |
| `src/lib/tskit.ts` | loaders, relations, `canReport` and effects for `createTrustSafety`; signed media URLs and `hmaMedia`; `syncToCoop`, the one place writes queue a sync (`ts.enqueueSync(ref, { tx })`); `tskit()`, the process's instance |
| `src/lib/prisma-storage.ts` | tskit's storage on Prisma: a `sqlStorage` executor over `$queryRawUnsafe` and interactive transactions, so `{ tx }` joins the app's `prisma.$transaction` |
| `src/instrumentation-node.ts` | migrations, `ts.ready()` (the poller) before the server takes requests; shutdown |
| `src/app/tskit/[...path]/route.ts` | `createRouteHandlers` (`@tskit/next`): the webhook (raw body), the JSON API as the signed-in user, and the Web Components bundle |
| `src/app/posts/route.ts` | `POST /posts` and the upload gate (`ts.media.check`); `requireActive` answers a suspended user 403 |
| `src/app/actions.ts` | server actions: signup, edits, deletes, comments; the suspension gate (`requireActive` from `@tskit/next`, which renders `forbidden()`) |
| `src/app/media/[file]/route.ts` | signed media URLs for Coop and HMA |
| `src/lib/session.ts` | `currentMe()`: one `ts.me` read per request for the header and pages, which also gates the edit page (`forbidden()`) |
| `src/components/raw-html.tsx` | `@tskit/ui/html` helpers and elements in the pages |
| `prisma/` | the app's tables; tskit's are in the `tskit` Postgres schema, outside Prisma Migrate, and come from `ts.storage.migrate()` |

## Next.js specifics

- **Prisma transactions.** `prismaStorage` runs tskit's SQL through `$queryRawUnsafe` on the
  transaction client, so `ts.enqueueSync(ref, { tx })` inside `prisma.$transaction(async (tx) => …)`
  commits or rolls back with the app's writes. Prisma's transaction client is recognised by what it
  lacks (`$connect`, its `ITXClientDenyList`). tskit's own transactions are Prisma interactive
  transactions at READ COMMITTED with a 90 s timeout (a webhook's dispatch can take up to 60 s).
- **One instance per process.** Next.js bundles `instrumentation.ts` and each route separately, so
  the Prisma client and `tskit()` live on `globalThis`.
- **Bundling.** Turbopack bundles `@tskit/ui` and `@tskit/next`: pages use `@tskit/ui/html` (no Node
  APIs), and `createRouteHandlers` serves the UI bundle from `@tskit/ui/serve`, which carries it in
  its module rather than reading files next to it. `tskit.config.js` is loaded by Node
  (`import(/* turbopackIgnore: true */ …)`).
- **Shutdown.** `next start` runs with `NEXT_MANUAL_SIG_HANDLE=true`, so SIGTERM and SIGINT reach the
  app, which closes tskit and exits; Next.js offers no hook to stop accepting requests first.
- **Status codes.** Form errors on signup and login come back through `useActionState` (200), and a
  suspended user's server action renders `forbidden()` (`requireActive`, with
  `experimental.authInterrupts`). In `POST /posts`, a route handler, the same call answers an empty 403.
