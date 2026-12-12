import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'

import { currentMe } from '#services/trust_safety'

/** The suspension gate: posting, commenting and editing need an active account (tskit's ledger, via `ts.me`). */
export default class ActiveMiddleware {
  async handle(ctx: HttpContext, next: NextFn) {
    if ((await currentMe(ctx))?.active) return next()
    ctx.response.status(403)
    return ctx.view.render('pages/message', { title: 'Suspended', body: '<p>Your account is suspended.</p>' })
  }
}
