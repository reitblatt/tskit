import { defineConfig } from '@adonisjs/core/http'

import { appUrl } from '#start/env'

export const http = defineConfig({
  generateRequestId: true,
  allowMethodSpoofing: false,
  useAsyncLocalStorage: false,
  cookie: { domain: '', path: '/', maxAge: '2h', httpOnly: true, secure: appUrl.startsWith('https:'), sameSite: 'lax' },
})
