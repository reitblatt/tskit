import { defineConfig, stores } from '@adonisjs/session'

import { appUrl } from '#start/env'

export default defineConfig({
  enabled: true,
  cookieName: 'adonis-session',
  clearWithBrowser: true,
  age: '2h',
  cookie: { path: '/', httpOnly: true, secure: appUrl.startsWith('https:'), sameSite: 'lax' },
  store: 'cookie',
  stores: { cookie: stores.cookie() },
})
