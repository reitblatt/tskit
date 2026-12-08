// [glue] Coop REST client (API-key auth). Endpoints: docs/api/{items,report,appeal}.md.
// Errors carry `retryable` so the outbox knows whether to try again.

export class CoopClient {
  constructor({ baseUrl, apiKey }) {
    this.base = `${baseUrl}/api/v1`;
    this.apiKey = apiKey;
  }

  async #post(path, body) {
    let res;
    try {
      res = await fetch(`${this.base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(body),
        // /items/async hashes every image via HMA inline before answering, so it is not instant.
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw Object.assign(new Error(`Coop ${path} unreachable: ${e.message}`), { retryable: true });
    }
    const text = await res.text();
    if (!res.ok) {
      throw Object.assign(new Error(`Coop ${path} -> ${res.status}: ${text.slice(0, 500)}`), {
        retryable: res.status >= 500 || res.status === 429,
        status: res.status,
      });
    }
    return text ? JSON.parse(text) : null;
  }

  submitItems(items) {
    return this.#post('/items/async/', { items });
  }

  submitReport(report) {
    return this.#post('/report', report);
  }

  submitAppeal(appeal) {
    return this.#post('/report/appeal', appeal);
  }
}

// ---- identity mapping: app objects -> Coop items ---------------------------------------------
// [glue] Item ids are the app's own ids; typeIds come from coop-config.json (setup script).

export function userToCoopItem(user, cfg) {
  return { id: user.id, typeId: cfg.itemTypes.user, data: { name: user.username, joinedAt: user.created_at } };
}

export function photoToCoopItem(photo, imageUrl, cfg) {
  return {
    id: photo.id,
    typeId: cfg.itemTypes.photo,
    data: {
      image: imageUrl,
      caption: photo.caption,
      owner: { id: photo.owner_id, typeId: cfg.itemTypes.user },
      uploadedAt: photo.created_at,
    },
  };
}
