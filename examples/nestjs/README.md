# NestJS example

The reference app (`../shared/SPEC.md`) on NestJS 12 (Express platform), TypeORM on Postgres and
BullMQ (`@nestjs/typeorm`, `@nestjs/bullmq`). It runs on http://localhost:4120 with the database
`tskit_nestjs` and BullMQ keys under `tskit-nestjs` in the Redis at `localhost:6379`.

## Run

Prerequisites: Node 24, pnpm; Coop (API :8080, review console :3000, item-processing and
webhook-delivery workers, `ALLOW_USER_INPUT_LOCALHOST_URIS=true`), HMA (:9876) and Redis running locally.

```bash
pnpm install && pnpm build                 # repo root
pnpm provision                             # once: this example's Coop org, .env, tskit sync
pnpm build && pnpm start                   # tsc to dist/, then http://localhost:4120
```

Moderate at http://localhost:3000 as the org admin (`COOP_ADMIN_EMAIL` / `COOP_ADMIN_PASSWORD` in
`.env`) → Review Console. `pnpm exec tskit doctor --db postgres://postgres:postgres123@localhost:5432/tskit_nestjs`
checks the setup.

Each process runs the BullMQ sync worker and tskit's poller (reports, appeals) unless
`RUN_WORKER=0`: run web processes that way beside one worker process.

The build is plain `tsc` (legacy decorators and `emitDecoratorMetadata`, ESM output); the Nest CLI
isn't needed.

## Test

```bash
pnpm test:e2e   # waits while another example's suite runs
```

The shared suite (`../shared/e2e`) against this app on :4120 and a web-only second instance on
:4121, with a fresh `tskit_nestjs_e2e` database, `.data/e2e` and the BullMQ prefix
`tskit-nestjs-e2e` (emptied by `scripts/reset-queue.js`). It empties this example's Coop review
queues and adds to its org's history and HMA banks.

## Where tskit is wired

| File | What |
| --- | --- |
| `tskit.config.js` | `appConfig('nestjs')`: the Coop setup shared by all examples |
| `src/trust-safety/trust-safety.provider.ts` | the `TRUST_SAFETY` provider: loaders, relations, `canReport` and effects for `createTrustSafety`; signed media URLs and `hmaMedia`; `ts.storage.migrate()` and `ts.ready()` |
| `src/trust-safety/typeorm-storage.ts` | `sqlStorage` over the TypeORM DataSource: `{ tx }` is an `EntityManager` from `dataSource.transaction()` |
| `src/trust-safety/coop-sync.service.ts` | `CoopSync.queue(ref, { tx })`, the one place writes queue a sync: a BullMQ job added after the transaction commits (a TypeORM subscriber); its processor calls `ts.syncItem` |
| `src/trust-safety/trust-safety.module.ts` | `TskitModule.forRootAsync` (`@tskit/nestjs`): `POST /tskit/webhook`, `/tskit/api/*`, the UI bundle under `/tskit/ui/`, with `getUser` from the session; `ts.close()` on shutdown |
| `src/trust-safety/media.controller.ts` | `/media/:file`: signed image URLs |
| `src/main.ts` | `bodyParser: false` (parsers are per route; tskit's routes read their own), the shutdown order (HTTP server, then `app.close()`) |
| `src/posts/posts.controller.ts` | `RequireActiveGuard` (`@tskit/nestjs`): the suspension gate (`ts.isActive`) on posting, commenting and editing |
| `src/posts/posts.service.ts` | the upload gate (`ts.media.check`) in `create`; every post and comment write queues a sync |
| `src/views/` | `@tskit/ui` helpers and elements in the pages; `ts.me()` in the layout |
| `src/debug/debug.controller.ts` | `/_debug/items/:entity/:id` (only with `ENABLE_DEBUG_ROUTES=1`) |

## Delivery to Coop

BullMQ lives in Redis, so the job can't commit with the Postgres write: `CoopSync` adds it right
after the commit. A crash between the two loses that sync until the item's next write. The request
doesn't wait for the add: TypeORM keeps the transaction's connection until its commit subscribers
return, so awaiting it would let a Redis outage hang every write and use up the Postgres pool. While
Redis is down, writes still succeed and their adds wait in ioredis's offline queue until it is back
(a process stopped meanwhile loses them until each item's next write). Jobs retry
100 times with backoff capped at 10 minutes (about 16 hours), and use BullMQ deduplication with
`keepLastIfActive`, so one item never has two syncs running at once. For the stronger guarantee,
call `ts.enqueueSync(ref, { tx })` there instead and let tskit's poller deliver.
