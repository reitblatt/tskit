import { defineConfig } from '@adonisjs/core/bodyparser'
import { MAX_IMAGE_BYTES } from '@tskit-examples/shared/app'

export default defineConfig({
  allowedMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
  form: { convertEmptyStringsToNull: false, trimWhitespaces: true, types: ['application/x-www-form-urlencoded'] },
  // Coop's webhooks (the raw body is `request.raw()`) and the /tskit/api calls (64 kB, checked there).
  json: { convertEmptyStringsToNull: false, trimWhitespaces: false, limit: '1mb', types: ['application/json'] },
  multipart: {
    autoProcess: true,
    convertEmptyStringsToNull: false,
    trimWhitespaces: true,
    processManually: [],
    // The image plus the form's text fields.
    limit: MAX_IMAGE_BYTES + 64 * 1024,
    types: ['multipart/form-data'],
  },
})
