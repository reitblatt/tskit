// Framework-independent pieces of the reference app that every example shares, so the examples
// differ only in their framework, ORM and queue code.
import { randomBytes } from 'node:crypto';

/**
 * Ids are globally unique and never reused: Coop keeps item history forever, so an id reused after
 * a local database reset would attach new content to an old item's history, strikes and decisions.
 */
export const newId = (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`;

export const now = () => new Date().toISOString();

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
/** File extension for an accepted image type; Coop infers the media kind from it. */
export const extOf = (mime) => EXT[mime] ?? 'bin';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** The image type from the bytes' signature (PNG, JPEG, GIF, WebP), or null: never trust the upload's own type. */
export function sniffImage(bytes) {
  const b = !bytes || Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Post status after the upload gate's verdict (`ts.media.check`). */
export const GATE_STATUS = { allow: 'published', hold: 'held', block: 'blocked' };

/** Flash message after creating a post, by its status. */
export const POST_CREATED = {
  published: 'Post published.',
  held: 'Your post is being reviewed and is only visible to you for now.',
  blocked: 'Your post was not published: its image matches an image that is not allowed.',
};

/** Usernames: 3-32 of A-Z a-z 0-9 _ -. Passwords: at least 6 characters. */
export const validSignup = (username, password) => /^[A-Za-z0-9_-]{3,32}$/.test(username ?? '') && (password ?? '').length >= 6;

/** Refuses to start without a secret of at least 32 characters: a known default would let anyone forge sessions or media URLs. */
export function requireSecret(name) {
  const value = process.env[name] ?? '';
  if (value.length < 32) throw new Error(`${name} must be set to at least 32 random characters (openssl rand -hex 32); see .env.example`);
  return value;
}
