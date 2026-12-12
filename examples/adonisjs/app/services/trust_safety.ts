import app from '@adonisjs/core/services/app'

import type { AppTrustSafety } from '../trust_safety.js'

let ts: AppTrustSafety

await app.booted(async () => {
  ts = await app.container.make('tskit')
})

export { ts as default }
