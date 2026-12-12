import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

import type { HttpContext } from '@adonisjs/core/http'
import { uiDir } from '@tskit/ui'

import { media, signer } from '#services/media'
import Post from '#models/post'
import ts from '#services/trust_safety'

const API_BODY_LIMIT = 64 * 1024
const UI_DIR = resolve(uiDir)

/** tskit's routes: Coop's webhooks, the JSON API of the @tskit/ui elements and their bundle. */
export default class TskitController {
  /** Coop signs the bytes it sends: the JSON parser keeps them as `request.raw()`. */
  async webhook({ request, response }: HttpContext) {
    const result = await ts.handleWebhook({
      rawBody: Buffer.from(request.raw() ?? '', 'utf8'),
      signature: request.header('coop-signature'),
      deliveryId: request.header('coop-delivery-id'),
    })
    return response.status(result.status).json(result.body)
  }

  async api({ request, response, auth }: HttpContext) {
    if (Buffer.byteLength(request.raw() ?? '') > API_BODY_LIMIT) return response.status(413).json({ error: 'Request body too large' })
    const result = await ts.http.handle({
      method: request.method(),
      path: request.url().slice('/tskit/api'.length) || '/',
      query: request.qs(),
      body: request.body(),
      user: auth.user ? { id: auth.user.id } : null,
    })
    return response.status(result.status).json(result.body)
  }

  /** `elements.js` and its imports. */
  async ui({ params, response }: HttpContext) {
    const file = resolve(UI_DIR, ...params['*'])
    if (!file.startsWith(UI_DIR + sep) || !file.endsWith('.js') || !existsSync(file)) return response.notFound('')
    return response.type('text/javascript').send(await readFile(file))
  }

  /** Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire. */
  async media({ params, request, response }: HttpContext) {
    const id = signer.verifyRequest(params.file, request.qs())
    if (!id) return response.forbidden('')
    const post = await Post.find(id)
    if (!post?.imageFile) return response.notFound('')
    return response.type(post.imageMime!).header('cache-control', 'private, no-store').send(media.read(post.imageFile))
  }
}
