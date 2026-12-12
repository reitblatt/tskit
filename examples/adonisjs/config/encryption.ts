import env from '#start/env'
import { defineConfig, drivers } from '@adonisjs/core/encryption'

// Encrypts the session cookie: instances that share SESSION_SECRET share sessions.
const encryptionConfig = defineConfig({
  default: 'gcm',
  list: {
    gcm: drivers.aes256gcm({ keys: [env.get('SESSION_SECRET')], id: 'gcm' }),
  },
})

export default encryptionConfig

declare module '@adonisjs/core/types' {
  export interface EncryptorsList extends InferEncryptors<typeof encryptionConfig> {}
}
