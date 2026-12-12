# ts-library

Prototype of a drop-in trust & safety SDK for app developers, backed by ROOST tools
(Coop for review/actions, HMA for hash matching, Coop signals for classification).

- `examples/` — one reference app (`examples/shared/SPEC.md`), with one example per framework listed
  in `examples/shared/STACKS.md`, starting with `examples/express`, the reference implementation
- `packages/` — the shared library (Phase 3)
- `docs/` — design docs, upstream issue drafts, and the findings of the two apps built directly
  against ROOST APIs (`docs/findings/`)

## Develop

Node 24 and pnpm. `pnpm install` from the root installs the library and every example.

| Covers | Command |
| --- | --- |
| Library (`packages/`) | `pnpm build`, `pnpm test` (Vitest), `pnpm lint` (type-check, tests included) |
| Library, with Postgres | `TSKIT_TEST_PG_URL=postgres://… pnpm test:pg` |
| Library dependencies | `pnpm audit:packages`: the root's and `packages/*`' dependency closure, not the examples' |
| Examples | `pnpm check:examples` (type-check and build each), `pnpm audit:examples` |
| One example, end to end | `cd examples/<framework> && pnpm test:e2e` (needs a local Coop; `examples/shared/SPEC.md` §11) |
| Everything's dependencies | `pnpm audit` |

## License

Apache-2.0. See [LICENSE](LICENSE).
