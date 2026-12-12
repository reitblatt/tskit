import type { HttpContext } from '@adonisjs/core/http'
import app from '@adonisjs/core/services/app'

import type { AppTrustSafety } from '../trust_safety.js'

let ts: AppTrustSafety

await app.booted(async () => {
  ts = await app.container.make('tskit')
})

export { ts as default }

type Me = Awaited<ReturnType<AppTrustSafety['me']>>
const meByRequest = new WeakMap<HttpContext, Promise<Me | null>>()

/** tskit's view of the signed-in user (suspension, unread notices), or null; read once per request, so the gate, the page and the layout agree. */
export function currentMe(ctx: HttpContext) {
  let me = meByRequest.get(ctx)
  if (!me) {
    const user = ctx.auth.user
    me = user ? ts.me(ts.ref('user', user.id)) : Promise.resolve(null)
    meByRequest.set(ctx, me)
  }
  return me
}
