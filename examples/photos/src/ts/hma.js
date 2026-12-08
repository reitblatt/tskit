// [glue] Direct HMA client. The app needs it for two things Coop can't do:
//   1. a synchronous "is this a known-bad image?" check before publishing (Coop's sync endpoint
//      doesn't hash images; its async endpoint has no completion callback), and
//   2. adding a moderator-confirmed image to a bank (Coop has no add-to-bank API/action).
// HMA has no auth. Always pass `banks=` or the lookup searches every tenant's banks.

const TIMEOUT_MS = 5000;

/**
 * POST /m/lookup with the image bytes. Returns { matchedBanks: [hmaName], matches, hashes? }.
 * Response shape from HMA: { <signal_type>: { <bank_name>: [{ bank_content_id, distance }] } }.
 */
export async function lookupImage(hmaUrl, bytes, bankNames, { filename = 'upload' } = {}) {
  if (!bankNames?.length) throw new Error('lookupImage: refuse to search all banks');
  const form = new FormData();
  form.append('photo', new Blob([bytes]), filename);
  const qs = new URLSearchParams({ banks: bankNames.join(','), bypass_coinflip: 'true' });
  const res = await fetch(`${hmaUrl}/m/lookup?${qs}`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HMA lookup failed: ${res.status} ${await res.text()}`);
  const body = await res.json();
  const matched = new Set();
  const matches = [];
  for (const [signalType, byBank] of Object.entries(body)) {
    for (const [bank, hits] of Object.entries(byBank ?? {})) {
      if (hits?.length) {
        matched.add(bank);
        for (const h of hits) matches.push({ signalType, bank, ...h });
      }
    }
  }
  return { matchedBanks: [...matched], matches };
}

/** POST /c/bank/{name}/content (multipart). `metadata` keys allowed by HMA: content_id, content_uri, json. */
export async function addImageToBank(hmaUrl, hmaBankName, bytes, metadata = {}) {
  const form = new FormData();
  form.append('photo', new Blob([bytes]), 'banked');
  if (Object.keys(metadata).length) form.append('metadata', JSON.stringify(metadata));
  const res = await fetch(`${hmaUrl}/c/bank/${encodeURIComponent(hmaBankName)}/content`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HMA add-to-bank failed: ${res.status} ${await res.text()}`);
  return res.json();
}

export async function indexStatus(hmaUrl) {
  const res = await fetch(`${hmaUrl}/m/index/status`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  return res.json();
}
