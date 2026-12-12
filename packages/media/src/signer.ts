import { createHmac, timingSafeEqual } from 'node:crypto';

export interface MediaSignerOptions {
  /** HMAC key, at least 32 characters. */
  secret: string;
  /** Base URL Coop, HMA and moderators' browsers can all reach. HMA in Docker can't reach `localhost` (R10). */
  baseUrl: string;
  /** Path prefix on `baseUrl`. Default `/media`. */
  path?: string;
  /** Must outlive the longest a job can wait in review plus the appeal window. Default 30 days. */
  ttlMs?: number;
  now?: () => number;
}

export interface MediaSigner {
  /** `${baseUrl}/media/<id><ext>?exp=…&sig=…`. Coop infers the media kind from the extension. */
  url(id: string, ext?: string): string;
  verify(id: string, exp: unknown, sig: unknown): boolean;
  /**
   * Checks a request's file name and query (e.g. Express `req.params.file` and `req.query`); returns the id if valid.
   * `file` is the decoded path segment, as routers pass route params.
   */
  verifyRequest(file: string, query: { exp?: unknown; sig?: unknown }): string | null;
}

/**
 * HMAC-signed media URLs. Coop and HMA fetch media unauthenticated, and held or blocked
 * media must not be public, so the URLs handed to them bypass visibility rules until they expire.
 */
export const MIN_SECRET_LENGTH = 32;

export function createMediaSigner(opts: MediaSignerOptions): MediaSigner {
  // Anyone who knows the secret can mint URLs to held and blocked media.
  if (typeof opts.secret !== 'string' || opts.secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`createMediaSigner: secret must be at least ${MIN_SECRET_LENGTH} characters (e.g. \`openssl rand -hex 32\`)`);
  }
  const ttl = opts.ttlMs ?? 30 * 24 * 3600 * 1000;
  const now = opts.now ?? Date.now;
  const base = `${opts.baseUrl.replace(/\/$/, '')}${opts.path ?? '/media'}`;
  const sign = (id: string, exp: number) => createHmac('sha256', opts.secret).update(`${id}.${exp}`).digest('base64url');

  const verify = (id: string, exp: unknown, sig: unknown) => {
    const e = Number(exp);
    if (!id || !Number.isFinite(e) || e < now() || typeof sig !== 'string') return false;
    const want = Buffer.from(sign(id, e));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
  };

  return {
    url(id, ext = '') {
      const exp = now() + ttl;
      const suffix = ext && !ext.startsWith('.') ? `.${ext}` : ext;
      return `${base}/${encodeURIComponent(id)}${suffix}?exp=${exp}&sig=${sign(id, exp)}`;
    },
    verify,
    verifyRequest(file, query) {
      const id = file.replace(/\.[A-Za-z0-9]+$/, '');
      return verify(id, query.exp, query.sig) ? id : null;
    },
  };
}
