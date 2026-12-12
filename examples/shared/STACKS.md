# Stacks

Each example uses its framework's usual ORM or query layer and job queue. Postgres (the server
Coop's compose file starts, a `tskit_<framework>` database) unless noted. Hono is the SQLite
example, so SQLite and tskit's poller stay covered.

How items reach Coop: **queue** = the app's job, queued in the write's transaction, whose worker
calls `ts.syncItem(ref)`; **poller** = `ts.enqueueSync(ref, { tx })` in the write's transaction and
tskit's own poller. Reports and appeals always go through tskit's poller.

| Framework | ORM / query layer | Database | Item sync | Why |
| --- | --- | --- | --- | --- |
| Express | Kysely (`@tskit/kysely`) | Postgres | queue: pg-boss | the reference; Express has no ORM of its own, and pg-boss enqueues in the app's Postgres transaction |
| Fastify | `@fastify/postgres` (node-postgres, SQL) | Postgres | poller | Fastify's own Postgres plugin; Fastify has no queue, so this is the plain-SQL `sqlStorage` executor on Postgres with tskit's poller |
| NestJS | TypeORM (`@nestjs/typeorm`) | Postgres | queue: BullMQ (`@nestjs/bullmq`) | Nest's first-party ORM and queue integrations |
| AdonisJS | Lucid | Postgres | queue: `@adonisjs/queue` | Adonis's own ORM and queue |
| Next.js (App Router) | Prisma | Postgres | poller (started in `instrumentation.ts`) | Prisma is the usual Next.js ORM; Next has no queue, and `next start` is a long-running server |
| Hono | Drizzle ORM | SQLite | poller | Hono + Drizzle is the usual lightweight pairing; the SQLite example (single instance: no two-instance test) |
| SvelteKit | Drizzle ORM (`sv add drizzle`) | Postgres | poller | the official SvelteKit add-on; no queue in SvelteKit |
| Nuxt | Prisma (client in a server util) | Postgres | poller (Nitro plugin) | the Prisma Nuxt module is deprecated, so the client is created directly; Nitro's scheduled tasks run per minute at best, too coarse for delivery |
| React Router 7 (framework mode) | Drizzle ORM | Postgres | poller | the official `node-postgres` template's stack |
| Koa | Knex | Postgres | queue: graphile-worker | Koa's long-standing query builder; graphile-worker adds jobs with SQL in the same transaction |

Redis-backed queues (BullMQ) use the Redis at `localhost:6379` under a `tskit-<framework>` key
prefix, and reset only their own keys: never `FLUSHDB` or `FLUSHALL`.

tskit's storage on an ORM other than Kysely is `sqlStorage(executor)` from `@tskit/core`, with an
executor over the ORM's driver (`query` and `transaction`, and `isTransaction` for the ORM's
transaction handle) so `{ tx }` joins the app's transaction. Report its size.
