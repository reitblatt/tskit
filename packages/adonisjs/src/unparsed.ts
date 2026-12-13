import type { HttpContext } from '@adonisjs/core/http';

// Symbol.for: the same mark if two copies of the package are loaded.
const UNPARSED = Symbol.for('@tskit/adonisjs.unparsed');

/** Marks a route handler that reads the request body itself. */
export function markUnparsed<T extends object>(handler: T): T {
  return Object.assign(handler, { [UNPARSED]: true });
}

/** Whether the request's route has a handler `markUnparsed` marked. */
export function isUnparsed(ctx: HttpContext): boolean {
  const handler = ctx.route?.handler as { [UNPARSED]?: boolean } | undefined;
  return handler?.[UNPARSED] === true;
}
