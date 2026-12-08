# R4: An HTTP custom signal for self-hosted classifiers

- **Target repo:** roostorg/coop
- **Title:** `Add an HTTP signal that calls an org-configured classifier endpoint`
- **Related:** #1439 (Sentinel signal), #1564 (configurable OpenAI endpoint), the plugin mechanism in `docs/integrations/custom.md`

## Problem

Coop has no way to call a classifier the adopter runs themselves (a fine-tuned image model, an internal spam service) from a rule without shipping code. The `CUSTOM` signal type is a stub: `UnusedCustomSignal` already stores `callbackUrl`, `callbackUrlHeaders` and `callbackUrlBody`, but it is disabled and `run()` throws. The plugin route works, but needs an npm package, an entry in `integrations.config.json` and a rebuilt and restarted server and worker image, per classifier. The built-in image classifiers (OpenAI, Google Content Safety) need paid or approved keys.

## Evidence

- `server/services/signalsService/signals/CustomSignal.ts:12`: `class UnusedCustomSignal`, `:78`: `throw new Error('Not implemented.')`.
- `docs/integrations/custom.md`: plugins are installed packages loaded at startup.
- Photos example (finding G1): no image classifier could be used without paid keys, and none was faked; the app relies on HMA plus review only.

## Proposed fix

Finish the `CUSTOM` signal as an HTTP signal, configured per org in the UI or by API (R2):

- Config: URL, auth headers (stored like action callback headers), input (text, image URL, or the whole item), output type (score 0–1, or label set), timeout, and a cost tier for rule ordering.
- Request: `POST` a JSON body `{ item: { id, typeId }, input: { text | imageUrl }, signalId }`, signed with the org's webhook key, so the classifier can verify it is Coop.
- Response: `{ score: number }` or `{ labels: [{ label, score }] }`, validated; a timeout or non-2xx makes the signal "errored" in the rule evaluation, which rules already handle for third-party signals.
- Requests go through `fetchHTTP` with an explicit `isUntrustedUrl` decision (org-configured, so egress protection like `HMA_ALLOWED_HOSTNAMES` applies).

## Why it matters for SDK integrations

Most platforms that adopt an SDK already have, or will train, their own classifiers. Letting a rule call one by URL keeps the "decide in Coop, enforce in the app" model; without it, apps classify on their side and push scores in item fields, which splits policy logic between two places and loses Coop's rule history for those decisions.
