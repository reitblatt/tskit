# The reference app

Every framework example (`examples/<framework>/`) builds this one app idiomatically in its
framework, ORM and queue (see `STACKS.md`), and must pass the shared Playwright suite in `e2e/`.
This file is the contract: build from it, not from another example's code. `examples/express`
is the reference implementation.

The app is a small community site: members post (with an optional image), comment, report posts,
comments and users, and appeal decisions. Its trust & safety runs on tskit and ROOST tools: Coop
for review, rules, actions, strikes, reports and appeals; HMA for the image upload gate and banks.

## 1. Shared pieces (`@tskit-examples/shared`)

Depend on `"@tskit-examples/shared": "workspace:*"` and use these instead of writing your own:

| Import | What |
| --- | --- |
| `@tskit-examples/shared/tskit-config` | `appConfig('<framework>')`: the whole Coop setup. Your `tskit.config.js` is `export default appConfig('<framework>')` |
| `@tskit-examples/shared/frameworks` | `framework(name)` (ports), `databaseUrl(name, e2e?)` |
| `@tskit-examples/shared/app` | `newId`, `now`, `sniffImage`, `extOf`, `MAX_IMAGE_BYTES`, `GATE_STATUS`, `POST_CREATED`, `validSignup`, `requireSecret` |
| `@tskit-examples/shared/debug` | `debugItem(ts, ref, row)`: the debug route's JSON |
| `@tskit-examples/shared/playwright` | `exampleConfig({...})` for your `playwright.config.js` |

The tskit packages are `@tskit/core` (`createTrustSafety`, `ts.http.handle()`, `sqlStorage`),
`@tskit/kysely`, `@tskit/media` (`hmaMedia`, `createMediaSigner`), `@tskit/ui` (HTML helpers and the
Web Components bundle in `uiDir`) and `@tskit/cli`. `@tskit/express` is for Express; examples on
frameworks that hand handlers a Web `Request` (Hono) use `createFetchHandler` from `@tskit/core`
and `createUiServer` from `@tskit/ui/serve`; others wire `ts.http.handle()` and
`ts.handleWebhook()` themselves (section 6).

## 2. Entities and Coop config

`tskit-config.js` declares (summary; the file is authoritative):

| Entity | Coop kind | Fields (loader returns these keys) |
| --- | --- | --- |
| `user` | user | `username` string!, `bio`, `joinedAt` datetime!, `suspended` boolean (unversioned) |
| `post` | content | `title` string!, `body` string!, `image` image (the file extension, e.g. `png`; omit without an image), `author` ref:user!, `createdAt`, `url`, `deleted` |
| `comment` | content | `body` string!, `author` ref:user!, `post` ref:post!, `createdAt`, `url`, `deleted`; `whenDeleted: 'ignore'` |

- Policies: Spam, Harassment, Hate speech, Prohibited imagery, Sensitive imagery, Other (the report reasons).
- Actions → effects your app implements: `remove` / `restore` (post, comment; strikes), `ban`
  (post: banks the image in `knownBad`, then runs `remove`), `hold` / `approve` (post), `suspend` /
  `unsuspend` (user, or the author of a post or comment), `warn` (notice only, no effect).
- Rules: scam phrase `free-crypto-giveaway` in a post or comment body → remove; post image in
  `knownBad` → remove; in `needsReview` → hold; `dm for prices` / `cash app me` in a post body → hold.
- Banks `knownBad` and `needsReview`, seeded with generated images. Upload gate: `knownBad` blocks,
  `needsReview` holds, HMA errors hold; a dismiss ("Ignore") of a held post runs `approve`.
- Strikes: 3 → `suspend`. Queues `reports` and `appeals`. Notice links: appeal `/account`, reports `/reports`.

## 3. Data and statuses

Tables are yours (your ORM's migrations or schema). What matters is the behaviour:

- **users**: id, username (unique), password hash, bio, created_at, suspended (set by the
  `suspend` effect, cleared by `unsuspend`; send the user to Coop again when it changes).
- **posts**: id, author, title, body, image file and MIME type (optional), `status`, the gate
  result (JSON), created_at, edited_at.
  `status`: `published` | `held` (author only) | `blocked` (upload gate; author only) | `removed` | `deleted` (by its author).
- **comments**: id, post, author, body, `status` (`published` | `removed` | `deleted`), created_at.
- Ids: `newId('u' | 'p' | 'c')`. Never reuse ids: Coop keeps item history forever.
- Images: files under `DATA_DIR/media`, named `<post id>.<ext>`. Deleting a post deletes its file.

Effects are idempotent status transitions (a transition from any other status does nothing):

| Effect | posts | comments | users |
| --- | --- | --- | --- |
| `remove` | published, held → removed | published → removed | |
| `restore` | removed, blocked, held → published | removed → published | |
| `hold` | published → held | | |
| `approve` | held, removed, blocked → published | | |
| `suspend` / `unsuspend` | | | set / clear suspended, then sync the user |

Loaders and hooks get the transaction tskit runs in as `{ tx }`: query through it when it is set.
`canReport`: users always; posts and comments only when `published` (and not deleted). `describe`:
`user: (u) => '@' + u.username`. `relations.thread`: the post's last 20 comments, oldest first;
`relations.byCreator`: the user's 5 newest posts and 5 newest comments.

## 4. Pages and routes

Server-rendered (or SSR'd) HTML; client-side frameworks render the same markup. Every page has the
layout below. Forms post as `application/x-www-form-urlencoded`, except new posts (`multipart/form-data`).
Redirects carry a flash message as `?flash=<text>`, shown by the layout.

| Route | Who | What |
| --- | --- | --- |
| `GET /healthz` | anyone | `200 {"ok":true}` once the app is ready (the E2E start check) |
| `GET /signup`, `POST /signup` | anyone | fields `username`, `password`, `bio`; invalid (`validSignup`) → 400, taken → 409; success logs in and redirects to `/` |
| `GET /login`, `POST /login` | anyone | wrong credentials → 401; success → `/` |
| `POST /logout` | anyone | clears the session → `/` |
| `GET /` | anyone | feed of the 50 newest published posts; new-post form for active users, `posting-suspended` for suspended ones |
| `POST /posts` | active user | multipart `title`, `body`, optional `image` (section 5); suspended → 403; missing title/body → back to `/` with a flash |
| `GET /posts/:id` | see below | the post, its comments, the comment form |
| `GET /posts/:id/image` | | the image: anyone if published; its author unless deleted; else 404 |
| `GET /posts/:id/edit`, `POST /posts/:id/edit` | author, active | `title`, `body`; only `published` posts (else 404); syncs; → `/posts/:id` |
| `POST /posts/:id/delete` | author | status `deleted`, image file removed, syncs; → `/me?flash=Post deleted` |
| `POST /posts/:id/comments` | active user | `body`; only on published posts; syncs; → `/posts/:id#<comment id>` |
| `POST /comments/:id/delete` | author | status `deleted`, syncs; → `/posts/:post?flash=Comment deleted` |
| `GET /users/:username` | anyone | profile: bio, joined, `profile-suspended` if suspended, report button (not on your own), published posts |
| `GET /me` | user | "My posts": every own post but deleted ones, with status and appeal form |
| `GET /reports` | user | `<ts-my-reports>` |
| `GET /notifications` | user | `<ts-notifications mark-read empty-text="No notifications.">` |
| `GET /account` | user, also suspended | `<ts-appeal-form empty-text="None. Keep it up!">`: every decision about the user, with appeal forms |
| `GET /media/:file` | signed URL | the image for Coop, HMA and moderators (`signer.verifyRequest`); bad signature 403, no image 404; `cache-control: private, no-store` |
| `/tskit/webhook`, `/tskit/api/*`, `/tskit/ui/*` | | tskit (section 6) |

Routes for signed-in users redirect to `/login` without a session. Not found → 404 page.

`GET /posts/:id` visibility: a `held` or `blocked` post is visible only to its author; to anyone
else it answers 404 with `<p data-testid="not-available">`. A `removed` post shows its author the
post with `post-removed-own`, everyone else only the `post-removed` placeholder (200). A `deleted`
post shows `post-deleted` to everyone.

### Markup the E2E suite relies on

Labels are matched by text (`getByLabel`), buttons by role and name.

| Where | Element |
| --- | --- |
| layout, signed in | `<a data-testid="whoami" href="/users/:username">@username</a>`; `data-testid="suspended-badge"` when suspended; links Notifications (`nav-notifications`, unread count in `unread-count`), My posts, My reports, Account; Log out button |
| layout | `suspendedBannerHtml(me, { appealHref: '/account' })` for signed-in users; `<p data-testid="flash">` with the flash text; `uiScript()` in `<head>` |
| signup / login | labels `Username`, `Password`, `Bio` (signup only); buttons `Sign up` / `Log in` |
| home | `<form data-testid="new-post-form">` with labels `Title`, `Body`, `Image (optional)` (file input `name=image`) and `<button data-testid="submit-post">`; feed items `data-testid="feed-post" data-id=<id>` |
| home, suspended | `<p data-testid="posting-suspended">` instead of the form |
| post page | `<article data-testid="post" data-id data-status>`, `data-testid="post-body"`, `<img data-testid="post-image">`; for the author: `uploadStatusHtml` when held or blocked, an `Edit` link (published only) and a `Delete` button; for other signed-in users on published posts: `reportButtonHtml('post:<id>')` |
| post placeholders | `post-removed` (others), `post-removed-own` (inside the author's `post` card, `moderationNoticeHtml`), `post-deleted` |
| comments | `data-testid="comment" data-id`, `comment-body`; own: `Delete` button; others: `reportButtonHtml('comment:<id>')`; `comment-removed` (others), `comment-deleted`; form label `Add a comment`, `<button data-testid="submit-comment">` (active users, published posts) |
| edit | labels `Title`, `Body`; button `Save` |
| profile | `reportButtonHtml('user:<id>', { heading: 'Report @<username>' })`; `profile-suspended` |
| `/me` | per post `data-testid="my-post" data-id data-status=<status>`, `uploadStatusHtml`, `<ts-appeal-form enforcement=<id>>` for the decision that `canAppeal` or has an `appeal` (from `ts.status(ref).enforcements`), `<button data-testid="delete">` |

## 5. tskit integration points

| Where | What |
| --- | --- |
| Startup | open the database, create the app's tables, apply tskit's migrations (`ts.storage.migrate()`, or `tskit migrations sql` into your migration tool), `await ts.ready()`; start your queue worker when `RUN_WORKER` isn't `0` |
| Every write of a user, post or comment (signup, create, edit, delete, suspension, upload gate status) | queue a sync **in the write's transaction**: `ts.enqueueSync(ref, { tx })` (tskit's poller sends it), or your queue's job, whose worker calls `await ts.syncItem(ref)` after commit. A queue outside the database (Redis) can't join the transaction: add its job right after commit, and say in the README that a crash between the two loses that sync until the item's next write. One call site per app |
| `POST /posts` with an image | sniff the type (`sniffImage`, reject others), write the file, insert the post as `held`, then **outside any transaction** `await ts.media.check({ bytes, ref, filename })`; then in one transaction set `status = GATE_STATUS[verdict]`, store the result (without `matches`) and queue the sync. Blocked posts are synced too: Coop's rule adds the strike. Redirect to `/posts/:id?flash=<POST_CREATED[status]>` |
| Reports, appeals, notifications | the `@tskit/ui` elements call `/tskit/api/*` (`ts.http.handle`); tskit's poller sends reports and appeals to Coop |
| Notices | the default inbox (`notify` not set): `<ts-notifications>` and `ts.me(user).unread` |
| Suspension gate | posting, commenting and editing need `await ts.isActive(userRef)`; else 403 |
| Webhook | `POST /tskit/webhook`: raw body → `ts.handleWebhook({ rawBody, signature: header 'coop-signature', deliveryId: header 'coop-delivery-id' })` → reply `status` with JSON `body`. Must see the unparsed bytes |
| Media URLs | `mediaUrl: (ref, field, ext) => signer.url(ref.id, ext)` with `createMediaSigner({ secret: MEDIA_URL_SECRET, baseUrl: MEDIA_BASE_URL })`; `media: hmaMedia({ read })` reading the post's file (for `ban`) |
| Shutdown | on SIGTERM/SIGINT: stop accepting requests, stop the queue, `await ts.close()` |
| Delivery | `delivery: { intervalMs: RUN_WORKER === '0' ? false : 1000 }` |

## 6. Framework glue

`@tskit/express`, or `createFetchHandler` and `createUiServer` for a Web `Request`, do all of this.
With the Fetch pair the app still hands them the request before anything reads its body (else tskit
answers 500 to the webhook and to API requests with a JSON body), supplies `getUser`, and routes the
same path it passes as `basePath` (a prefix of the request's full path). Otherwise mount under `/tskit`:

- `POST /tskit/webhook`: the raw body, before any body parser (section 5).
- `/tskit/api/*`: JSON. Call `ts.http.handle({ method, path, query, body, user, contentType })`
  with `path` below `/tskit/api` (e.g. `/me/reports`), `body` the parsed JSON, `user` `{ id }` of
  the session user or null, `contentType` the request's `Content-Type` header; reply `status` with
  JSON `body`. Limit bodies to 64 kB. `ts.http.handle` answers 415 to any request but GET and
  HEAD not typed `application/json`, body or not, so a cross-site page needs a CORS preflight; to
  leave those bodies unparsed, check `refuseContentType(method, contentType)` first.
- `GET /tskit/ui/*`: static files from `uiDir` (`@tskit/ui`), `elements.js` and its imports, as
  JavaScript.

Report where this took more than a few lines (body parsing, raw bodies, static files, sessions).

## 7. Debug routes (`ENABLE_DEBUG_ROUTES=1` only)

`GET /_debug/items/:entity/:id` → `debugItem(ts, ref, row)` where `row` is `{ status, owner, gate }`:

| entity | status | owner | gate |
| --- | --- | --- | --- |
| post | its status | author id | stored gate result or null |
| comment | its status | author id | |
| user | `suspended` or `active` | its id | |

Unknown entity or id → 404. The suite reads the gate result, the ledger, banked content, and
webhook deliveries (to replay one) from it.

## 8. Environment

| Variable | Default | |
| --- | --- | --- |
| `PORT` | the framework's port (below) | listen on all interfaces: HMA's container fetches media via the Docker bridge |
| `APP_URL` | `http://localhost:$PORT` | post and comment URLs sent to Coop; the webhook URL |
| `DATABASE_URL` | `databaseUrl('<framework>')`: Postgres `tskit_<framework>` | created if missing. SQLite examples: a file path, default `$DATA_DIR/app.sqlite` |
| `DATA_DIR` | `.data` | media files (and SQLite) |
| `MEDIA_BASE_URL` | `$APP_URL` | base of signed media URLs; `http://172.18.0.1:$PORT` on a dev box |
| `SESSION_SECRET`, `MEDIA_URL_SECRET` | none | required, 32+ characters (`requireSecret`) |
| `RUN_WORKER` | `1` | `0`: web only (no queue worker, no tskit poller) |
| `ENABLE_DEBUG_ROUTES` | off | `1` enables section 7 |
| `COOP_URL`, `COOP_UI_URL`, `COOP_API_KEY`, `COOP_ADMIN_EMAIL`, `COOP_ADMIN_PASSWORD`, `HMA_URL` | | read by `tskit-config.js` and the test kit |
| `REDIS_URL` | `redis://localhost:6379` | Redis-backed queues only: keys under a `tskit-<framework>` prefix |

The app loads `.env` from its directory (secrets and Coop credentials, written by provisioning);
real environment variables win over it.

## 9. Ports

Coop calls `http://localhost:<port>/tskit/webhook`, so an example always runs on its port; the E2E
suite starts a web-only second instance on the second port. Ports must not be on the Fetch
standard's blocked list (e.g. 4190), which Node's `fetch` and browsers refuse.

| Framework | Directory | Port | Second | Dev DB / E2E DB |
| --- | --- | --- | --- | --- |
| Express | `express` | 4100 | 4101 | `tskit_express` / `tskit_express_e2e` |
| Fastify | `fastify` | 4110 | 4111 | `tskit_fastify` / `_e2e` |
| NestJS | `nestjs` | 4120 | 4121 | `tskit_nestjs` / `_e2e` |
| AdonisJS | `adonisjs` | 4130 | 4131 | `tskit_adonisjs` / `_e2e` |
| Next.js (App Router) | `nextjs` | 4140 | 4141 | `tskit_nextjs` / `_e2e` |
| Hono | `hono` | 4150 | (none: SQLite) | `.data/app.sqlite` / `.data/e2e/app.sqlite` |
| SvelteKit | `sveltekit` | 4160 | 4161 | `tskit_sveltekit` / `_e2e` |
| Nuxt | `nuxt` | 4170 | 4171 | `tskit_nuxt` / `_e2e` |
| React Router 7 (framework mode) | `react-router` | 4180 | 4181 | `tskit_react_router` / `_e2e` |
| Koa | `koa` | 4192 | 4193 | `tskit_koa` / `_e2e` |

## 10. One Coop org per example

Each example has its own Coop org, admin and API key (in its `.env`) and its own
`.tskit/state.json`. A shared org doesn't work: Coop sends every decision of an org to one URL
(each action's callback, the appeal callback and the org-wide Ignore callback), while the examples
listen on different ports. Re-pointing a shared org before each run would only be safe under the E2E
lock and would break every other example's development server meanwhile. Separate orgs also keep
review queues (`resetQueues` empties the org's), strikes and HMA banks (the ban test adds to its
org's `knownBad`) apart.

Provisioning is one command, safe to re-run:

```bash
pnpm --filter @tskit-examples/shared provision <framework>
```

It creates the org with Coop's `create-org-and-user` script (`COOP_SERVER_DIR`, default
`~/coop/server`) unless `.env` already has `COOP_API_KEY`, writes the credentials, secrets and
`MEDIA_BASE_URL` to `examples/<framework>/.env`, and runs `tskit sync --yes --wait-index`.

## 11. The E2E suite

`e2e/*.spec.js`, run from the example with `pnpm test:e2e`, which takes the E2E lock (see
`IMPLEMENTING.md`). `playwright.js` starts the example with `DATA_DIR=.data/e2e`, a fresh E2E
database (`scripts/reset.js` drops and recreates `tskit_*` databases only), debug routes on, and
the second instance; the global setup checks Coop, HMA, the API key and the org's webhook URL, and
empties the org's review queues. Moderator decisions are made by clicking in Coop's review console
(`Moderator` from `@tskit/testing`).

| Spec | Covers |
| --- | --- |
| `reports.spec.js` | report → remove (author and reporter notified, removed placeholder); report user → suspend (banner, 403, profile); report comment → ignore; warn; report image post → remove + suspend author in one decision |
| `appeals.spec.js` | appeal a removal from `/account` → accepted → restored; appeal a suspension → rejected; text-rule hold → remove → appeal from `/me` → accepted |
| `edges.spec.js` | proactive scam rule; forged and unsigned webhooks; signed replay (duplicate; ignored after a reversal); two reporters resolved by one decision; edit after report; delete post before review (recorded); delete comment before review (no-op) |
| `two-instances.spec.js` | report, decision and appeal through the web-only instance (skipped with `secondInstance: false`) |
| `uploads.spec.js` | benign image published, no rule matched; known-bad blocked (exact and altered JPEG), Coop's rule recorded without a second notice; text rule holds a published post; 3 strikes suspend |
| `moderation.spec.js` | needs-review held at upload, Ignore publishes it; remove and ban → altered re-upload blocked → accepted appeal un-banks |
