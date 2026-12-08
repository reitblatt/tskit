# Snapshare: photo-sharing example (App B)

A small Express + SQLite photo-sharing app with trust & safety wired **directly** to ROOST tools
(no shared library): HMA for perceptual-hash matching, Coop for rules, review, actions, strikes,
reports and appeals. See `INTEGRATION_LOG.md` (what it took, with evidence).

## Prerequisites
- Node 24, pnpm 11
- Coop API (`:8080`), Coop UI (`:3000`), Coop ItemProcessingWorker, and HMA (`:9876`) running locally.

## One-time setup
```bash
pnpm install           # from the repo root (photos is a workspace member); or, standalone from here:
                       # pnpm install --ignore-workspace
# Create an org in Coop (prints an API key)
(cd ~/coop/server && node --env-file-if-exists=.env ./build/bin/create-org-and-user.js \
  --name "Photos Example" --email photos-admin@example.com --website http://localhost:4200 \
  --firstName Photos --lastName Admin --password '<password>')
cp .env.example .env   # fill COOP_API_KEY, COOP_ADMIN_PASSWORD; check MEDIA_BASE_URL
pnpm setup:coop        # idempotent: item types, policies, banks, actions, queues, rules, appeals,
                       # strikes, seeds HMA banks, waits for HMA's index; writes coop-config.json
bash scripts/install-browser-libs.sh   # Playwright Chromium + its libs/fonts without root
```

## Run
```bash
pnpm start             # http://localhost:4200
pnpm gen:images        # sample images in data/samples (known-bad, altered copies, benign)
pnpm test:e2e          # Playwright against the real app + Coop + HMA (starts the app if needed)
```

## What happens to an upload
1. App stores the file, asks HMA synchronously (`/m/lookup`, this org's banks only):
   known-bad bank -> **blocked**; needs-review bank -> **held** (only the uploader sees it); else **published**.
2. App submits the photo to Coop (`/items/async`) via a retrying outbox.
3. Coop rules (same banks + caption terms) send webhooks: Remove (+strike), Hold (+enqueue to review).
4. Moderators decide in Coop's review console; webhooks map to remove / remove+ban (app adds the
   image to the HMA bank) / approve / suspend; "Ignore" restores a held photo; appeal decisions
   restore or confirm. Uploaders get in-app notifications and can appeal removals.
