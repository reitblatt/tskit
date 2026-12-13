import type { HttpContext } from '@adonisjs/core/http'

import { media, signer } from '#services/media'
import Post from '#models/post'

export default class MediaController {
  /** Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire. */
  async show({ params, request, response }: HttpContext) {
    const id = signer.verifyRequest(params.file, request.qs())
    if (!id) return response.forbidden('')
    const post = await Post.find(id)
    if (!post?.imageFile) return response.notFound('')
    return response.type(post.imageMime!).header('cache-control', 'private, no-store').send(media.read(post.imageFile))
  }
}
