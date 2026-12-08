// Thin REST client for the three Coop endpoints the app calls at runtime.
// Everything is authenticated with the org API key (X-API-KEY).

export class CoopError extends Error {
  constructor(message, { status, body, retryable }) {
    super(message);
    this.status = status;
    this.body = body;
    this.retryable = retryable;
  }
}

export class CoopClient {
  constructor({ baseUrl, apiKey, timeoutMs = 10_000 }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  async #post(path, body) {
    let res;
    try {
      res = await fetch(`${this.baseUrl}/api/v1${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new CoopError(`Coop unreachable: ${e.message}`, { status: 0, retryable: true });
    }
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = text;
    }
    if (!res.ok) {
      const detail = json?.errors?.map((e) => [e.title, e.detail, e.pointer].filter(Boolean).join(' ')).join('; ');
      throw new CoopError(`Coop ${path} -> ${res.status}: ${detail ?? text}`, {
        status: res.status,
        body: json,
        // 4xx (bad payload / bad key) won't fix itself; 429/5xx might.
        retryable: res.status === 429 || res.status >= 500,
      });
    }
    return json;
  }

  /** POST /items/async — 202, no body. Used for proactive rules + keeping Coop's copy fresh. */
  submitItems(items) {
    return this.#post('/items/async/', { items });
  }

  /** POST /report — 201 { reportId }. */
  submitReport(report) {
    return this.#post('/report', report);
  }

  /** POST /report/appeal — 204. */
  submitAppeal(appeal) {
    return this.#post('/report/appeal', appeal);
  }
}
