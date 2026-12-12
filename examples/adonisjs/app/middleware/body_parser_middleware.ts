import BodyParserMiddleware from '@adonisjs/core/bodyparser_middleware'
import type { HttpContext } from '@adonisjs/core/http'
import app from '@adonisjs/core/services/app'
import type { NextFn } from '@adonisjs/core/types/http'

/** Routes that read the request stream themselves: Coop signs the exact bytes it sends. */
const UNPARSED = new Set(['/tskit/webhook'])

/** Adonis's bodyparser on every route but those in UNPARSED. */
export default class BodyParser {
  async handle(ctx: HttpContext, next: NextFn) {
    if (ctx.route && UNPARSED.has(ctx.route.pattern)) return next()
    const parser = await app.container.make(BodyParserMiddleware)
    return parser.handle(ctx, next)
  }
}
