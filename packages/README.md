# @tskit quickstart

Trust & safety for an Express app on [ROOST Coop](https://github.com/roostorg/coop):
users report content, moderators decide in Coop's review console, and the decision
comes back to your app as an effect you write. `examples/express` is the full version
of what follows.

| Package | What |
| --- | --- |
| `@tskit/core` | `defineConfig`, `createTrustSafety`: item sync, reports/appeals, webhooks, ledger, notifications, migrations; `createFetchHandler` (webhook + JSON API on `Request`/`Response`) |
| `@tskit/kysely` | `kyselyStorage(db)` for Postgres and SQLite, `nodeSqlite` (`node:sqlite` for Kysely) |
| `@tskit/express` | `tskitRouter` (webhook + JSON API + UI bundle), `requireActive` |
| `@tskit/next` | `createRouteHandlers` (webhook + JSON API + UI bundle as a Next.js App Router catch-all route), `requireActive` |
| `@tskit/ui` | Web Components (`<ts-report-button>`, `<ts-my-reports>`, `<ts-notifications>`, `<ts-appeal-form>`, …) and SSR helpers (`@tskit/ui/html`, no Node APIs); `createUiServer`/`serveUi` (`@tskit/ui/serve`) and `uiDir` serve the bundle |
| `@tskit/media` | HMA upload gate, add-to-bank, signed media URLs |
| `@tskit/cli` | `tskit sync`, `tskit doctor`, `tskit migrations sql`, `tskit migrate`, `tskit webhooks list/replay` |
| `@tskit/testing` | `Moderator` (decide jobs via GraphQL or Coop's console), image fixtures, browser bootstrap |

## 1. Coop org and config

You need a Coop org, its API key, and an org admin login (Coop's config API needs a
user session). Put them in `.env` next to the config:

```bash
COOP_API_KEY=…
COOP_ADMIN_EMAIL=admin@example.com
COOP_ADMIN_PASSWORD=…
```

`tskit.config.js`:

```js
import { defineConfig } from '@tskit/core';

export default defineConfig({
  coop: { url: 'http://localhost:8080', apiKey: process.env.COOP_API_KEY },
  webhookUrl: 'http://localhost:3001/tskit/webhook',
  entities: {
    user: { kind: 'user', fields: { username: 'string!' }, roles: { displayName: 'username' } },
    post: {
      kind: 'content',
      fields: { title: 'string!', body: 'string!', author: 'ref:user!' },
      roles: { displayName: 'title', creatorId: 'author' },
    },
  },
  policies: { spam: { name: 'Spam', type: 'SPAM' } },
  actions: {
    remove: { name: 'Remove content', on: ['post'], undo: 'restore', state: 'removed' },
  },
  queues: { reports: { name: 'Reports', default: true }, appeals: { name: 'Appeals', appeals: true, default: true } },
  appeals: { enabled: true },
});
```

```bash
pnpm exec tskit sync         # prints the plan
pnpm exec tskit sync --yes   # creates item types, policy, action, queues, callbacks; writes .tskit/state.json
```

Gitignore `.tskit/`: the state file holds per-environment Coop ids.

## 2. Wire the app

```js
import { DatabaseSync } from 'node:sqlite';
import { createTrustSafety } from '@tskit/core';
import { tskitRouter } from '@tskit/express';
import { kyselyStorage, nodeSqlite } from '@tskit/kysely';
import { Kysely, SqliteDialect } from 'kysely';
import config from './tskit.config.js';

// Postgres works the same way: new Kysely({ dialect: new PostgresDialect({ pool }) }).
const db = new Kysely({ dialect: new SqliteDialect({ database: nodeSqlite(new DatabaseSync('app.db')) }) });
const byId = (tx, table, id) => (tx ?? db).selectFrom(table).selectAll().where('id', '=', id).executeTakeFirst();

const ts = createTrustSafety({
  config,
  storage: kyselyStorage(db),
  // Loaders get the transaction tskit runs in as { tx }: query through it when it is set.
  load: {
    user: async (id, { tx }) => {
      const u = await byId(tx, 'users', id);
      return u && { username: u.username };
    },
    post: async (id, { tx }) => {
      const p = await byId(tx, 'posts', id);
      return p && { title: p.title, body: p.body, author: p.author_id };
    },
  },
  // Only what the reporter can see is reportable (required: hidden items mustn't be probeable).
  canReport: async ({ target }, { tx }) => !(await byId(tx, 'posts', target.id))?.hidden,
  effects: {
    remove: ({ ref }) => db.updateTable('posts').set({ hidden: 1 }).where('id', '=', ref.id).execute(),
    restore: ({ ref }) => db.updateTable('posts').set({ hidden: 0 }).where('id', '=', ref.id).execute(),
  },
});

// Before any body parser: Coop's webhook needs the raw body.
app.use(tskitRouter(ts, { getUser: (req) => req.user && { id: req.user.id } }));
await ts.ready(); // fails fast if the tskit_* tables are missing (step 3)

// Send content to Coop when it is created, edited or deleted: enqueueSync in the transaction that
// writes it commits or rolls back with it, and tskit's poller sends it within about a second.
app.post('/posts', async (req, res) => {
  await db.transaction().execute(async (tx) => {
    await tx.insertInto('posts').values(post).execute();
    await ts.enqueueSync(ts.ref('post', post.id), { tx });
  });
  /* … */
});

// On shutdown: finish in-flight sends.
process.once('SIGTERM', () => ts.close().finally(() => process.exit(0)));
```

An app with its own job queue sends a job instead of calling `enqueueSync`, and the job calls
`await ts.syncItem(ref)` after the commit (`docs/design-storage.md` §10). In a serverless
deployment set `delivery: { intervalMs: false }` and call `await ts.deliver()` from a cron.

Notices to users go to tskit's inbox (`<ts-notifications>`) by default. To send them your own way,
pass `notify: async (notice, { tx }) => …`: it runs in the decision's transaction, so a row
written through `tx` commits with the decision.

### Frameworks on `Request`/`Response`

Hono, Next.js route handlers, SvelteKit, React Router and Nitro/Nuxt get the same routes from
`createFetchHandler` and `createUiServer`. Each resolves to `null` for paths that aren't tskit's:

```js
import { createFetchHandler } from '@tskit/core';
import { createUiServer } from '@tskit/ui/serve';

// SvelteKit, for example. getUser's second argument is the handler's: whatever holds the session
// (SvelteKit's `event`, Hono's `c`, React Router's `context`, Nuxt's `event`).
const tskit = createFetchHandler(ts, { getUser: (request, event) => event.locals.user && { id: event.locals.user.id } });
const ui = createUiServer(); // the same `basePath` option as createFetchHandler's, if any

export const handle = async ({ event, resolve }) => (await tskit(event.request, event)) ?? ui(event.request) ?? resolve(event);
```

- The webhook gets the exact bytes, at most 1 MB; the API takes JSON objects or arrays in UTF-8
  (the default) or UTF-16, labelled `utf-*` as `express.json()` requires, at most 64 kB, or no
  body. Both are counted as the body streams, and past the limit the handler stops reading and
  answers 413. Pass a `Request` whose body stream applies backpressure: h3's `toWebRequest` queues
  the whole body as it arrives (build one from `Readable.toWeb(req)`).
- Every API request but GET and HEAD must carry `Content-Type: application/json`, body or not, or
  it is a 415: a cross-site page can send that header only after a CORS preflight, so a form, a
  no-cors `fetch` or `navigator.sendBeacon` can't change a signed-in user's state. Adapters pass
  the header to `ts.http.handle` as `contentType` and core enforces the rule;
  `createFetchHandler` and Express's `tskitRouter` check it with `refuseContentType` before
  reading the body.
- `createFetchHandler`, `createUiServer` and `tskitRouter` take the same `basePath` (default
  `/tskit`), normalized alike, and throw at creation for one no request path can match.
  `serveUi(request, { basePath })` is the one-call form of `createUiServer`.
- `createUiServer` carries the bundle in its own module, so it works where a bundler (Next.js, Vite,
  Nitro) moves the package, without `serverExternalPackages` or `ssr.external`. `uiDir` (a directory
  found next to the module) is for static file servers such as `express.static`, in unbundled code.
- Pages, including browser code, import the HTML helpers from `@tskit/ui/html`.
- Hooks and `{ tx }` are typed by your storage's transaction type: with `kyselyStorage(db)`, `tx`
  is a `Kysely<DB>`.

### Next.js (App Router)

`@tskit/next` is that handler as a catch-all route, plus a suspension gate:

```ts
// app/tskit/[...path]/route.ts
import { createRouteHandlers } from '@tskit/next';

// `ts`, or a function returning it (or a promise of it) for an instance started asynchronously.
// getUser runs in the route handler, so cookies() from next/headers works in it.
export const { GET, POST, PUT, PATCH, DELETE } = createRouteHandlers(ts, { getUser: async () => currentUser() });
```

```ts
// A server action, page or route handler that only active users may use.
import { requireActive } from '@tskit/next';

await requireActive(ts, user); // forbidden() for a suspended user; null (signed out) passes
```

- `basePath` is the route's folder: the default `/tskit` for `app/tskit/[...path]`, `/moderation`
  for `app/moderation/[...path]`. Leave out `next.config`'s own `basePath`: Next.js removes it from
  `request.url` before the route sees it. The browser and Coop still need it, so with
  `basePath: '/app'` in `next.config` pages use `uiScript('/app/tskit')` and Coop's webhook URL is
  `…/app/tskit/webhook`. Other paths below the folder answer a JSON 404.
- The UI bundle is served without waiting for `ts`; if a getter passed as `ts` throws, the webhook
  and API answer a JSON 500 and the error is logged as `[tskit]`.
- `requireActive` calls Next.js's `forbidden()`: enable `experimental.authInterrupts` in
  `next.config` and add `app/forbidden.tsx`. In a route handler it answers an empty 403.
- Next.js bundles `@tskit/next` (leave it out of `serverExternalPackages`) and resolves its
  `next/navigation` for the route's layer. It also imports under plain Node, as in tests whose
  dependencies aren't bundled: `requireActive` then loads `next/navigation.js`, and `forbidden()`
  works once `__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS` is set, as `next.config`'s
  `experimental.authInterrupts` sets it.
- The peer range starts at Next.js 16.5.1 because that (`examples/nextjs`) is the only version
  tested; nothing in the package needs a 16.5 feature.

## 3. Tables

```bash
pnpm exec tskit migrations sql --dialect sqlite --out migrations/   # one .sql file per migration, for your migration tool
pnpm exec tskit migrate --db app.db                                 # or apply them directly
```

In your pages:

```js
`<head>${uiScript()}</head>
 …
 ${reportButtonHtml(`post:${post.id}`)}
 <ts-notifications mark-read></ts-notifications>
 <ts-appeal-form></ts-appeal-form>`
```

## 4. Report → decision → effect

1. A user clicks **Report**, picks a reason and sends it. The report goes to Coop's
   review queue (retried until Coop accepts it), and shows as "Under review" in `<ts-my-reports>`.
2. A moderator opens the job in Coop's review console and picks **Remove content**.
3. Coop calls `/tskit/webhook`. tskit verifies the signature, drops repeats, runs your
   `remove` effect, records the decision, tells the author (with an appeal link) and
   tells the reporter the outcome.
4. If the author appeals in `<ts-appeal-form>` and the moderator accepts, tskit runs
   `restore`.

Check the setup with `pnpm exec tskit doctor --db <your sqlite file or postgres URL>`; it also lists
item syncs, reports and appeals Coop rejected or that keep failing. In Playwright tests, decide jobs with
`@tskit/testing`:

```js
import { Moderator } from '@tskit/testing';
const mod = await Moderator.fromConfig('tskit.config.js');
await mod.decide({ entity: 'post', id }, 'remove', { policy: 'spam' });
```

## Develop

```bash
pnpm install && pnpm build   # from the repo root
pnpm test                    # unit tests (vitest)
pnpm lint                    # type-check
pnpm audit:packages          # advisories in the library's dependencies only
```

`createUiServer` and `serveUi` serve `packages/ui/dist/bundle.js`, which
`packages/ui/scripts/embed-bundle.js` writes from tsc's output after tsc. A bare `tsc -b` (watch
mode, an IDE build) leaves it stale, and they serve the components as last embedded; `uiDir` and
`tskitRouter` read `dist` directly and are current. `pnpm build`, `pnpm lint`, `pnpm test`,
`pnpm --filter @tskit/ui build` and `node packages/ui/scripts/embed-bundle.js` rewrite it.
