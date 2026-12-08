// Local-disk media storage + signed URLs.
//
// [glue][decision] Coop and HMA only take media *URLs* and fetch them unauthenticated; the
// moderator's browser later loads the same URL straight from the app at review time
// (docs/api/items.md "Media access"). Held/blocked images must not be public, so every URL handed
// to Coop is an HMAC-signed URL that bypasses the app's visibility rules. It has to outlive the
// longest a job can sit in a queue (plus appeal windows), so it is valid for 30 days. Anyone who
// gets the URL (e.g. from a Coop screenshot/log) can view the image for that long.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SIGNED_URL_TTL_MS = 30 * 24 * 3600 * 1000;

export class MediaStore {
  constructor({ dataDir, appUrl, secret }) {
    this.dir = path.join(dataDir, 'media');
    fs.mkdirSync(this.dir, { recursive: true });
    this.appUrl = appUrl;
    this.secret = secret;
  }

  save(photoId, bytes, mime) {
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mime] ?? 'bin';
    const file = `${photoId}.${ext}`;
    fs.writeFileSync(path.join(this.dir, file), bytes);
    return file;
  }

  read(file) {
    return fs.readFileSync(path.join(this.dir, file));
  }

  delete(file) {
    fs.rmSync(path.join(this.dir, file), { force: true });
  }

  #sig(photoId, exp) {
    return crypto.createHmac('sha256', this.secret).update(`${photoId}.${exp}`).digest('base64url');
  }

  /** URL given to Coop/HMA. Ends in the file extension: Coop infers media kind from it. */
  signedUrl(photoId, file) {
    const exp = Date.now() + SIGNED_URL_TTL_MS;
    const ext = path.extname(file);
    return `${this.appUrl}/media/${photoId}${ext}?exp=${exp}&sig=${this.#sig(photoId, exp)}`;
  }

  verify(photoId, exp, sig) {
    if (!exp || !sig || Number(exp) < Date.now()) return false;
    const want = Buffer.from(this.#sig(photoId, exp));
    const got = Buffer.from(String(sig));
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }
}
