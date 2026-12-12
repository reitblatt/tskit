// The E2E debug route's response (`GET /_debug/items/:entity/:id`, only with ENABLE_DEBUG_ROUTES=1):
// the app's own view of an item next to tskit's ledger and the Coop webhooks received about it.

/**
 * `app`: what the app knows, `{ status, owner?, gate? }`, e.g. a post's status column, its author
 * id and the stored upload gate result.
 */
export async function debugItem(ts, ref, app) {
  const key = `${ref.entity}:${ref.id}`;
  const webhooks = await ts.storage.find('webhook_events', { ref: key }, { orderBy: 'receivedAt' });
  const enforcements = await ts.storage.find('enforcements', { ref: key });
  return {
    ref: key,
    status: app.status,
    owner: app.owner ?? null,
    gate: app.gate ?? null,
    ledger: await ts.status(ref),
    // HMA content `bank:` actions added for this item, also after an appeal reversed them.
    banked: enforcements.flatMap((e) => (e.banked ? [{ ...e.banked, reversed: Boolean(e.reversedAt) }] : [])),
    // `body` and `signature` are the delivery as received (a replay test re-sends them); `rules`
    // are the Coop rules that triggered an action, by name.
    webhooks: webhooks.map(({ kind, outcome, error, body, signature }) => ({
      kind,
      outcome,
      error,
      body,
      signature,
      rules: (JSON.parse(body).rules ?? []).map((r) => r.name),
    })),
  };
}
