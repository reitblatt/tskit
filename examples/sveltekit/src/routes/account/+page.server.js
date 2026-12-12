import { requireUser } from '#lib/server/guards.js';

export function load({ locals }) {
  requireUser(locals);
}
