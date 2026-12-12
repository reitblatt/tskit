# Implementing a framework example

For an agent building `examples/<framework>/`. Read `SPEC.md` (the contract) and `STACKS.md`
(your stack). `examples/express` is the reference: read it to compare, not to port line by line.
Build the app the way your framework's docs would.

## Build

- [ ] `examples/<framework>/package.json`: name `@tskit-examples/<framework>`, `"private": true`,
      Apache-2.0, `engines.node >=24`; depends on `@tskit-examples/shared`, `@tskit/core`,
      `@tskit/media`, `@tskit/ui` (`workspace:*`), your framework, ORM and queue; dev-depends on
      `@playwright/test` and `@tskit/cli`. Scripts: `start` (production), `dev`,
      `provision` (`pnpm --filter @tskit-examples/shared provision <framework>`), `sync`
      (`tskit sync`), `test:e2e` (`playwright test`).
- [ ] `tskit.config.js`: `export default appConfig('<framework>')`.
- [ ] `playwright.config.js`: `exampleConfig({ dir: import.meta.dirname, name, start, ... })`
      (`build` for a build step, `databaseUrl` and `secondInstance: false` for SQLite, `reset`
      for a Redis prefix; see `playwright.js`).
- [ ] `.gitignore` (`node_modules/`, `.env`, `.data/`, `.tskit/`, `test-results/`,
      `playwright-report/`, build output) and `.env.example` (as in `examples/express`, with your port).
- [ ] The app: SPEC sections 3-8. Every route, status rule, data-testid and integration point.
- [ ] Framework glue for `/tskit/webhook`, `/tskit/api/*`, `/tskit/ui/*` (SPEC 6) in your app,
      not a new package.
- [ ] `README.md`: what the stack is, how to run it (provision, start, test), where the tskit
      calls are (file per integration point), anything specific to the framework. Short; no history.

New dependencies: the framework, its ORM/query layer, queue and their direct helpers only. Each
must be MIT, Apache-2.0, BSD or ISC (check the package and its new transitive packages), install
with `pnpm --filter @tskit-examples/<framework> add`, and `pnpm audit` must show no new advisories.
`pnpm-workspace.yaml` refuses packages younger than 3 days; a package with an install script needs
an `allowBuilds` entry: ask in your report rather than adding one you're unsure of.

## Run

```bash
pnpm install && pnpm build                                     # repo root
pnpm --filter @tskit-examples/shared provision <framework>     # once: Coop org, .env, tskit sync
cd examples/<framework> && pnpm start                          # http://localhost:<port>
```

Chromium for Playwright: once per machine, `pnpm --filter @tskit-examples/shared exec
tskit-install-browser .playwright-libs` (libraries and fonts without root, used by every example).

The E2E suite, only while holding the lock (runs must never overlap: they share Coop, HMA and
the Docker bridge):

```bash
cd examples/<framework>
flock ~/tskit-notes/framework-examples/e2e.lock pnpm exec playwright test           # all
flock ~/tskit-notes/framework-examples/e2e.lock pnpm exec playwright test -g 'benign' # one test
```

The suite isn't yours to change: if a test fails, fix the app. If you believe a test or SPEC is
wrong or framework-hostile, say so in your report with the evidence, and don't edit
`examples/shared` beyond what your example strictly needs (say what and why).

## Done when

- [ ] The full suite passes three times in a row (all tests; the two-instance test only skipped
      for SQLite).
- [ ] `pnpm install`, `pnpm test` and `pnpm run lint` at the root are green.
- [ ] Commits with Conventional Commit subjects and the `Co-Authored-By` trailer; nothing pushed.

## Report

Short; details belong in your README.

- What you built: stack, versions, files.
- E2E: pass counts of the three runs (e.g. 23/23 ×3) and any flake, with cause.
- New direct dependencies: name, version, license.
- Glue size and friction: lines for the `/tskit` routes (webhook raw body, JSON API, static UI),
  the storage executor, sessions and multipart, and the queue; which of them were more than a few
  lines and why (this decides which `@tskit/<framework>` adapters are worth adding).
- Anything in tskit or SPEC that got in the way, and anything you couldn't do.
