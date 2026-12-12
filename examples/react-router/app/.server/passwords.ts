import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const hashPassword = (pw: string, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;

export function checkPassword(pw: string, stored: string) {
  const a = Buffer.from(hashPassword(pw, stored.split(':')[0]));
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}
