# R10: New bank content takes up to ~3 minutes to match

- **Target repo:** meta/ThreatExchange (HMA), plus a small roostorg/coop change
- **Title (meta/ThreatExchange):** `[hma] Make newly added bank content matchable without waiting for the next index rebuild`
- **Title (roostorg/coop):** `Make HMA index intervals configurable and document match latency`
- **Existing:** meta/ThreatExchange#892 (closed, "Add a settings pane for getting index last modified and rebuilding on demand", from the HMA 1.0 era); #2069 (open, shared index storage contract). Related on the Coop side: roostorg/coop#1594 (retroactively match new bank content against earlier items), #1416 (HMA health and observability), #1417 (document HMA workflows).

## Problem

After content is added to a bank (by a moderator's "ban" or by seeding), lookups don't match it until the indexer rebuilds the index and every matcher refreshes its cache: up to about 3 minutes with Coop's configuration. There's no API to force a rebuild or to ask whether a given content id is indexed yet, so a "ban, then block the re-upload" flow has a window where the re-upload passes, and tests have to poll.

Separately, HMA running in Docker can't fetch media from `localhost` URLs, and nothing reports why hashing failed (see R5 for Coop's silent hash failures).

## Evidence

- `hma/omm_config.py:47-48` (roostorg/coop): `TASK_INDEXER_INTERVAL_SECONDS = 60 * 2`, `TASK_INDEX_CACHE_INTERVAL_SECONDS = 60`; hard-coded, not read from the environment.
- Photos example (G12, G13): "ban → re-upload blocked ~1–2 min (up to ~3 min)"; the test suite needs a `waitForBankIndex` helper; ~30 minutes lost to Docker HMA failing to fetch `localhost` media.

## Proposed fix

meta/ThreatExchange:
- An incremental path: when content is added through `/c/bank/<name>/content`, also add its signals to an in-memory delta index that lookups consult until the next full rebuild (for PDQ, a small linear-scan delta is cheap).
- Or, at minimum, `POST /c/index/rebuild` (curator role) and `GET /c/bank/<name>/content/<id>` exposing an `indexed` flag or the index build time it is included in.

roostorg/coop:
- Read the intervals in `hma/omm_config.py` from env vars (`HMA_INDEXER_INTERVAL_SECONDS`, `HMA_INDEX_CACHE_INTERVAL_SECONDS`) with the current defaults.
- Document the expected latency in `docs/integrations/hma.md`, and that media URLs must be reachable from the HMA container (`host.docker.internal` or the Docker bridge address in local setups).

## Why it matters for SDK integrations

"Ban this image and block copies" is a headline feature for a T&S SDK; it should take effect on the next upload, not minutes later. Without a readiness signal, SDK test kits rely on sleeps, and apps can't tell users when a ban is in force.
