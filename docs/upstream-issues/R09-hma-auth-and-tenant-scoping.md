# R9: Authentication and per-tenant scoping for the HMA API

- **Target repo:** HMA lives in meta/ThreatExchange (`hasher-matcher-actioner/`, Coop pins `ghcr.io/meta/threatexchange/hma:1.2.2` in `hma/Dockerfile`). A short companion issue in roostorg/coop covers the docs.
- **Title (meta/ThreatExchange):** `[hma] Add API authentication and restrict callers to their own banks`
- **Title (roostorg/coop, docs):** `Document that HMA must not be reachable except from Coop`
- **Existing:** no matching open issue found in meta/ThreatExchange by search (searched with GitHub's public search API, since the org blocks fine-grained tokens; worth a manual check). Possibly related: meta/ThreatExchange#1831 ([hma] Design a v2 API), #1884 (closed, [hma] Add hook for setting up deployment-specific details, which may allow auth middleware), #2012 (closed, scope exchange credentials per exchange). On the Coop side, only the CLIP lookup passes `banks=` (`hmaService/index.ts:1085-1089`, since roostorg/coop#1553); the PDQ image matcher (`:1245-1248`) still queries every bank and filters the result, so Coop should also pass `banks=` there.

## Problem

HMA's HTTP API (`/m/lookup`, `/m/hash`, `/c/bank/*`, `/c/banks`) has no authentication. Anything that can reach it can list every bank, add or remove content, and match media against every bank. `GET /m/lookup` without `banks=` searches all banks, across all Coop orgs sharing the HMA instance. HMA also fetches any URL it is given (`HMA_ALLOWED_HOSTNAMES` is opt-in).

An app that wants a synchronous pre-publish check (see R5) or an "add to bank" (see R6) today calls HMA directly, so it needs network access to an unauthenticated service that holds every tenant's banks.

## Evidence

- Coop's dev `hma/omm_config.py` enables `ROLE_HASHER`, `ROLE_MATCHER`, `ROLE_CURATOR` and the UI with no auth setting; `docker-compose.yaml` binds HMA to `127.0.0.1:9876`, which is the only protection.
- Coop: `server/services/hmaService/index.ts:1215-1216` adds `banks=` "so HMA does not search other orgs'", i.e. HMA itself doesn't scope.
- Photos example (G11): the app had to pass `banks=` itself to avoid matching other orgs' banks; nothing enforced it.

## Proposed fix

meta/ThreatExchange:
- Optional API authentication: static bearer tokens from config (or the existing deployment hook), with roles matching the existing `ROLE_*` split (hash, match, curate).
- Optional token → allowed banks mapping, enforced on lookup (`banks=` intersected with the allowed set; no `banks=` means "all allowed banks", not "all banks") and on curation endpoints.

roostorg/coop:
- Document in `docs/integrations/hma.md` and the deployment guide that HMA must be reachable only by Coop's server and workers, and to set `HMA_ALLOWED_HOSTNAMES`.
- Once HMA supports tokens, send one from `HmaService` (`HMA_API_TOKEN`).

## Why it matters for SDK integrations

The SDK needs a fast media check before publishing. The safe design is to go through Coop (R5); until then, the only option is direct HMA access, and handing an app unauthenticated, unscoped access to a multi-tenant hash database (which for CSAM/NCII banks is sensitive in itself) is not something a library should make easy.
