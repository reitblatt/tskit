import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'

import { back, notFound } from '#controllers/redirects'
import { syncToCoop } from '#jobs/sync_to_coop'
import Comment from '#models/comment'
import Post from '#models/post'
import ts from '#services/trust_safety'

export default class CommentsController {
  async store(ctx: HttpContext) {
    const { params, request, response, auth } = ctx
    const post = await Post.find(params.id)
    if (post?.status !== 'published') return notFound(ctx)
    const body = request.input('body', '').trim()
    if (!body) return back(ctx, `/posts/${post.id}`, 'Comment is empty')
    const comment = await db.transaction(async (trx) => {
      const c = await Comment.create({ postId: post.id, authorId: auth.user!.id, body, status: 'published' }, { client: trx })
      await syncToCoop(trx, ts.ref('comment', c.id))
      return c
    })
    return response.redirect(`/posts/${post.id}#${comment.id}`)
  }

  async destroy(ctx: HttpContext) {
    const comment = await Comment.find(ctx.params.id)
    if (!comment || comment.authorId !== ctx.auth.user!.id) return notFound(ctx)
    await db.transaction(async (trx) => {
      await Comment.query({ client: trx }).where('id', comment.id).whereNot('status', 'deleted').update({ status: 'deleted' })
      await syncToCoop(trx, ts.ref('comment', comment.id))
    })
    return back(ctx, `/posts/${comment.postId}`, 'Comment deleted')
  }
}
