# Snapshare: photo-sharing example (App B)

A small Express + SQLite (through Kysely) photo-sharing app whose trust & safety runs on the `@tskit/*` library
(`packages/`), on ROOST tools: HMA for perceptual-hash matching, Coop for rules, review, actions,
strikes, reports and appeals. `INTEGRATION_LOG.md` and `FINDINGS.md` record what the direct
integration took before the library existed; `FINDINGS.md` ends with what the migration changed.

| File | What |
| --- | --- |
| `tskit.config.js` | entities, policies, actions, banks (with seed images), rules, queues, strikes, upload gate |
| `src/trust-safety.js` | how photos and users look to Coop, signed media URLs, and the effect of each decision on app data |
| `src/server.js` | the app; `ts.media.check` in the upload route, `ts.submit` in the transaction of each signup/upload/delete, `tskitRouter`, `requireActive` |
| `src/db.js` | one Kysely instance on `.data/photos.sqlite` (`node:sqlite` through `nodeSqlite`, WAL); startup applies the tskit migrations and awaits `ts.ready()` |
| `src/views.js` | pages, with `<ts-report-button>`, `<ts-appeal-form>` and `<ts-notifications>` from `@tskit/ui` |

## Prerequisites

- Node 24, pnpm 11
- Coop API (`:8080`), Coop UI (`:3000`), Coop ItemProcessingWorker, and HMA (`:9876`) running locally.

## One-time setup

```bash
pnpm install           # from the repo root: photos is a workspace member using @tskit/* via workspace:*
pnpm build             # from the repo root: builds packages/*
# Create an org in Coop (prints an API key)
(cd ~/coop/server && node --env-file-if-exists=.env ./build/bin/create-org-and-user.js \
  --name "Photos Example" --email photos-admin@example.com --website http://localhost:4200 \
  --firstName Photos --lastName Admin --password '<password>')
cp .env.example .env   # fill COOP_API_KEY, COOP_ADMIN_PASSWORD, SESSION_SECRET, MEDIA_URL_SECRET; check MEDIA_BASE_URL
pnpm sync              # prints what Coop needs to match tskit.config.js
pnpm sync --yes --wait-index   # applies it, seeds the HMA banks, waits for HMA's index,
                               # writes .tskit/state.json (per-environment ids; gitignored)
pnpm exec tskit-install-browser   # Playwright Chromium + libs/fonts without root (.playwright-libs/)
```

`tskit sync` adopts existing Coop objects by name and seeds HMA only with images it doesn't
already match, so it is safe to re-run. `pnpm exec tskit doctor` checks the whole setup.

`MEDIA_BASE_URL` must be reachable from HMA's Docker container and from moderators' browsers
(the Docker bridge gateway on a dev box, e.g. `http://172.18.0.1:4200`); the app listens on all
interfaces for that reason. `pnpm exec tskit doctor --db .data/photos.sqlite` asks HMA to fetch
the newest media URL the app sent to Coop, which proves that path.

`SESSION_SECRET` (signs session cookies) and `MEDIA_URL_SECRET` (signs media URLs, which bypass
visibility rules) have no defaults: the app refuses to start unless each is at least 32 random
characters (`openssl rand -hex 32`). The E2E suite generates fresh ones per run unless `.env` sets them.

## Run

```bash
pnpm start             # http://localhost:4200 (data in .data/)
pnpm gen:images        # sample images in data/samples (known-bad, altered copies, benign)
pnpm test:e2e          # Playwright against the real app + Coop + HMA; starts the app on a fresh .data/e2e
```

The E2E suite makes moderator decisions by clicking in Coop's review console (`Moderator` from
`@tskit/testing` finds and locks the job, then opens it there).

**Use a Coop org and HMA banks dedicated to this example.** The suite changes shared state:

- `Moderator.resetQueues()` deletes every job in every review queue of the org, in the global
  setup and before each test in `moderator.spec.js`.
- The ban test adds an image to the org's known-bad HMA bank. It takes it out again at the end
  (accepted appeal), but a run that fails in between leaves it there.
- Every run adds users, photos, reports, appeals and strikes to the org's history in Coop.

## What happens to an upload

1. The app stores the file and calls `ts.media.check`: a synchronous HMA lookup against this org's
   gate banks only. Known-bad bank -> **blocked**; needs-review bank -> **held** (only the uploader
   sees it); HMA down -> held; else **published**. A hold or block is recorded and the uploader notified.
2. In the transaction that sets the photo's status, `ts.submit(ref, undefined, { tx })` queues it
   for Coop (blocked ones too, so Coop's rules add the strike). The HMA lookup runs before that
   transaction: on SQLite a transaction holds the only connection, so it must stay short.
3. Coop rules (the same banks, caption terms) call back with Remove (+strike) or Hold (+review).
   A rule hit on a photo the gate already handled doesn't notify the uploader twice.
4. Moderators decide in Coop's review console: remove, remove and ban (the library adds the image
   to the HMA bank), approve, suspend uploader; "Ignore" publishes a held photo. Uploaders appeal
   removals from My photos; an accepted appeal restores the photo (and unbans the image).
