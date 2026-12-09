/** What a Coop answer means for a delivery (design-storage.md §3.1). */
export type CoopOutcome = 'sent' | 'rejected' | 'retryable' | 'misconfigured';

/**
 * Classifies a Coop REST answer for items, reports and appeals. `status` 0 or undefined is a
 * network failure. Coop reads item types from an eventually consistent cache, so a 400 naming an
 * unknown item type (just after `tskit sync`) is retried (upstream R07 asks for an error code).
 */
export function classifyCoopResponse(status: number | undefined, body?: unknown): CoopOutcome {
  if (status !== undefined && status >= 200 && status < 300) return 'sent';
  if (status === 401 || status === 403) return 'misconfigured';
  if (status === 400) {
    const errors = (body as { errors?: unknown } | null | undefined)?.errors;
    const unknownType =
      Array.isArray(errors) && errors.some((e) => typeof (e as { title?: unknown })?.title === 'string' && (e as { title: string }).title.startsWith('We could not find an Item Type'));
    return unknownType ? 'retryable' : 'rejected';
  }
  if (status === 413 || status === 422) return 'rejected';
  return 'retryable';
}

/** A Coop or network failure that may succeed later. `misconfigured`: Coop answered 401 or 403 (check the API key). */
export class CoopRetryableError extends Error {
  override name = 'CoopRetryableError';
  readonly status: number | undefined;
  readonly misconfigured: boolean;

  constructor(message: string, opts: { status?: number; misconfigured?: boolean; cause?: unknown }) {
    super(message, { cause: opts.cause });
    this.status = opts.status;
    this.misconfigured = opts.misconfigured ?? false;
  }
}

/** Coop REST error. `retryable` is false only when Coop will never accept the request (`classifyCoopResponse`). */
export class CoopError extends Error {
  override name = 'CoopError';
  readonly status: number;
  readonly body: unknown;
  readonly retryable: boolean;

  constructor(message: string, opts: { status: number; body?: unknown; retryable: boolean }) {
    super(message);
    this.status = opts.status;
    this.body = opts.body;
    this.retryable = opts.retryable;
  }
}

export interface CoopItem {
  id: string;
  typeId: string;
  data: Record<string, unknown>;
}

/** REST client for the API-key endpoints the runtime uses. */
export class CoopClient {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;

  constructor(opts: { url: string; apiKey: string; timeoutMs?: number }) {
    this.baseUrl = opts.url.replace(/\/$/, '');
    this.#apiKey = opts.apiKey;
    // /items/async hashes images through HMA before answering.
    this.#timeoutMs = opts.timeoutMs ?? 20_000;
  }

  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/v1${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-api-key': this.#apiKey },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (e) {
      throw new CoopError(`Coop ${path} unreachable: ${(e as Error).message}`, { status: 0, retryable: true });
    }
    const text = await res.text();
    let json: unknown = text;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // keep text
    }
    if (!res.ok) {
      const errors = (json as { errors?: { title?: string; detail?: string; pointer?: string }[] })?.errors;
      const detail = errors?.map((e) => [e.title, e.detail, e.pointer].filter(Boolean).join(' ')).join('; ');
      throw new CoopError(`Coop ${method} ${path} -> ${res.status}: ${detail ?? text.slice(0, 500)}`, {
        status: res.status,
        body: json,
        retryable: classifyCoopResponse(res.status, json) !== 'rejected',
      });
    }
    return json;
  }

  submitItems(items: CoopItem[]): Promise<unknown> {
    return this.request('POST', '/items/async/', { items });
  }

  submitReport(report: unknown): Promise<unknown> {
    return this.request('POST', '/report', report);
  }

  submitAppeal(appeal: unknown): Promise<unknown> {
    return this.request('POST', '/report/appeal', appeal);
  }
}

/**
 * Coop's GraphQL API as the review console uses it. Config, the signing key and the
 * review queues are only reachable with a user session, not the API key (R2).
 */
export class CoopAdmin {
  readonly baseUrl: string;
  readonly #email: string;
  readonly #password: string;
  #cookie: string | null = null;
  user: { id: string; orgId: string; email?: string } | null = null;

  constructor(opts: { url: string; email?: string; password?: string }) {
    if (!opts.email || !opts.password) {
      throw new Error('Coop admin email/password missing (COOP_ADMIN_EMAIL / COOP_ADMIN_PASSWORD): Coop config is only reachable with a user session.');
    }
    this.baseUrl = opts.url.replace(/\/$/, '');
    this.#email = opts.email;
    this.#password = opts.password;
  }

  async login(): Promise<{ id: string; orgId: string }> {
    const res = await fetch(`${this.baseUrl}/api/v1/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `mutation Login($input: LoginInput!) {
          login(input: $input) { __typename ... on LoginSuccessResponse { user { id orgId email } } }
        }`,
        variables: { input: { email: this.#email, password: this.#password } },
      }),
    });
    const json = (await res.json()) as { data?: { login?: { __typename: string; user?: { id: string; orgId: string } } } };
    if (json.data?.login?.__typename !== 'LoginSuccessResponse') {
      throw new Error(`Coop login failed for ${this.#email}: ${json.data?.login?.__typename ?? res.status}`);
    }
    this.#cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    this.user = json.data.login.user!;
    return this.user;
  }

  async gql<T = Record<string, unknown>>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (!this.#cookie) await this.login();
    const res = await fetch(`${this.baseUrl}/api/v1/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: this.#cookie! },
      body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (json.errors?.length) throw new Error(`Coop GraphQL: ${json.errors.map((e) => e.message).join('; ')}`);
    return json.data as T;
  }
}

/** Throws unless a GraphQL mutation union resolved to a success type. */
export function expectSuccess<T extends { __typename?: string }>(result: T, what: string): T {
  if (result?.__typename && !/Success/.test(result.__typename)) {
    throw new Error(`${what} failed: ${JSON.stringify(result)}`);
  }
  return result;
}
