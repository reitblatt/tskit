import BodyParserMiddleware from '@adonisjs/core/bodyparser_middleware';
import type { HttpContext } from '@adonisjs/core/http';
import type { NextFn } from '@adonisjs/core/types/http';

import { isUnparsed } from './unparsed.js';

/**
 * Adonis's bodyparser on every route but tskit's, which read their bodies themselves (Coop signs
 * the exact bytes of a webhook). In `start/kernel.ts`, in place of Adonis's:
 *   router.use([() => import('@tskit/adonisjs/bodyparser_middleware'), …])
 * It needs the matched route, so it goes in `router.use`, not `server.use`.
 */
export default class TskitBodyParserMiddleware {
  async handle(ctx: HttpContext, next: NextFn) {
    if (isUnparsed(ctx)) return next();
    const parser = await ctx.containerResolver.make(BodyParserMiddleware);
    return parser.handle(ctx, next);
  }
}
