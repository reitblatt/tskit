export interface HmaMatch {
  signalType: string;
  bank: string;
  bank_content_id?: number;
  distance?: number;
}

export interface HmaLookupResult {
  /** HMA bank names with at least one match. */
  matchedBanks: string[];
  matches: HmaMatch[];
  /** The media yielded no usable hash (e.g. a flat or tiny image has no valid PDQ hash): nothing can match it. */
  unhashable?: true;
}

/** HMA's 400 for media it hashed but whose hash isn't a valid signal (`invalid signal: ...`). */
const UNHASHABLE = /invalid signal|invalid pdq/i;

export class HmaError extends Error {
  override name = 'HmaError';
}

/**
 * Direct HMA client. HMA has no auth and searches every tenant's banks unless `banks=`
 * is given (R9), so lookups refuse to run without an explicit bank list.
 */
export class HmaClient {
  readonly url: string;
  readonly #timeoutMs: number;

  constructor(opts: { url: string; timeoutMs?: number }) {
    this.url = opts.url.replace(/\/$/, '');
    this.#timeoutMs = opts.timeoutMs ?? 5_000;
  }

  async lookup(bytes: Uint8Array, bankNames: string[], opts: { filename?: string } = {}): Promise<HmaLookupResult> {
    if (!bankNames.length) throw new HmaError('refusing to search all HMA banks: pass the banks to match against');
    const form = new FormData();
    form.append('photo', new Blob([bytes]), opts.filename ?? 'upload');
    const qs = new URLSearchParams({ banks: bankNames.join(','), bypass_coinflip: 'true' });
    const res = await fetch(`${this.url}/m/lookup?${qs}`, { method: 'POST', body: form, signal: AbortSignal.timeout(this.#timeoutMs) });
    if (!res.ok) {
      const text = await res.text();
      // No usable hash is "no match", not an outage: only real failures should trigger onError.
      if (res.status === 400 && UNHASHABLE.test(text)) return { matchedBanks: [], matches: [], unhashable: true };
      throw new HmaError(`HMA lookup failed: ${res.status} ${text.slice(0, 300)}`);
    }
    // { <signal_type>: { <bank_name>: [{ bank_content_id, distance }] } }
    const body = (await res.json()) as Record<string, Record<string, Omit<HmaMatch, 'signalType' | 'bank'>[]>>;
    const matched = new Set<string>();
    const matches: HmaMatch[] = [];
    for (const [signalType, byBank] of Object.entries(body ?? {})) {
      for (const [bank, hits] of Object.entries(byBank ?? {})) {
        if (!hits?.length) continue;
        matched.add(bank);
        for (const h of hits) matches.push({ signalType, bank, ...h });
      }
    }
    return { matchedBanks: [...matched], matches };
  }

  /** POST /c/bank/{name}/content. Coop can create banks but not add to them (R6). */
  async addContent(bankName: string, bytes: Uint8Array, metadata: { content_id?: string; content_uri?: string; json?: unknown } = {}): Promise<{ id?: number }> {
    const form = new FormData();
    form.append('photo', new Blob([bytes]), 'banked');
    if (Object.keys(metadata).length) form.append('metadata', JSON.stringify(metadata));
    const res = await fetch(`${this.url}/c/bank/${encodeURIComponent(bankName)}/content`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (!res.ok) throw new HmaError(`HMA add-to-bank failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as { id?: number };
  }

  /** DELETE /c/bank/{name}/content/{id}. */
  async removeContent(bankName: string, contentId: number | string): Promise<{ deleted?: number }> {
    const res = await fetch(`${this.url}/c/bank/${encodeURIComponent(bankName)}/content/${encodeURIComponent(String(contentId))}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (!res.ok) throw new HmaError(`HMA remove-from-bank failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as { deleted?: number };
  }

  /**
   * GET /h/hash?url=: HMA fetches the URL itself and hashes it. Proves the URL is reachable
   * from where HMA runs (its container), which is where bank and gate lookups fetch media.
   */
  async hashUrl(url: string): Promise<Record<string, string>> {
    const res = await fetch(`${this.url}/h/hash?${new URLSearchParams({ url })}`, { signal: AbortSignal.timeout(Math.max(this.#timeoutMs, 35_000)) });
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {
        // not JSON
      }
      throw new HmaError(`HMA could not hash ${url}: ${res.status} ${message.slice(0, 300)}`);
    }
    // An empty hash means HMA fetched the media but got no usable signal from it.
    return Object.fromEntries(Object.entries(JSON.parse(text) as Record<string, string>).filter(([, h]) => typeof h === 'string' && h !== ''));
  }

  /** Index build status. New bank content only matches after the next rebuild (R10). */
  async indexStatus(): Promise<unknown> {
    const res = await fetch(`${this.url}/m/index/status`, { signal: AbortSignal.timeout(this.#timeoutMs) });
    if (!res.ok) throw new HmaError(`HMA index status failed: ${res.status}`);
    return res.json();
  }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/status`, { signal: AbortSignal.timeout(this.#timeoutMs) });
      return res.ok;
    } catch {
      return false;
    }
  }
}
