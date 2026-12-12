import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'

import ts from '#services/trust_safety'

/** What the layout needs: the user, tskit's view of them (unread notices, suspension; loaded only when a page renders) and the flash message. */
export default class ViewContextMiddleware {
  handle(ctx: HttpContext, next: NextFn) {
    const user = ctx.auth.user
    ctx.view.share({
      user,
      flash: ctx.request.qs().flash,
      loadMe: () => ts.me(ts.ref('user', user!.id)),
    })
    return next()
  }
}
