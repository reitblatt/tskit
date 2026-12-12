import { readFile } from 'node:fs/promises'

import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'
import { extOf, GATE_STATUS, MAX_IMAGE_BYTES, newId, POST_CREATED, sniffImage } from '@tskit-examples/shared/app'

import { back, notFound } from '#controllers/redirects'
import { syncToCoop } from '#jobs/sync_to_coop'
import Comment from '#models/comment'
import Post from '#models/post'
import type User from '#models/user'
import { media } from '#services/media'
import ts from '#services/trust_safety'

const isActive = async (user?: User) => Boolean(user && (await ts.isActive(ts.ref('user', user.id))))
const withAuthor = (id: string) => Post.query().preload('author').where('id', id).first()
/** Only published posts can be edited: an author could otherwise swap in worse content after review. */
const editable = (post: Post | null, user: User): post is Post => post?.authorId === user.id && post.status === 'published'

// Every new, edited or deleted post is queued for Coop (syncToCoop) in the same transaction as the
// write, so Coop's rules see it and moderators see the latest version.
export default class PostsController {
  async index({ view, auth }: HttpContext) {
    const posts = await Post.query().preload('author').where('status', 'published').orderBy('created_at', 'desc').limit(50)
    return view.render('pages/home', { posts, active: await isActive(auth.user) })
  }

  async store(ctx: HttpContext) {
    const { request, auth } = ctx
    const title = request.input('title', '').trim()
    const body = request.input('body', '').trim()
    if (!title || !body) return back(ctx, '/', 'Title and body are required')
    const upload = request.file('image', { size: MAX_IMAGE_BYTES })
    if (upload && !upload.isValid) return back(ctx, '/', 'Images must be under 10 MB')
    const bytes = upload?.size && upload.tmpPath ? await readFile(upload.tmpPath) : null
    const mime = bytes && sniffImage(bytes)
    if (bytes && !mime) return back(ctx, '/', 'Images must be PNG, JPEG, GIF or WebP')
    const fields = { authorId: auth.user!.id, title, body }

    if (!bytes || !mime) {
      const post = await db.transaction(async (trx) => {
        const p = await Post.create({ ...fields, status: 'published' }, { client: trx })
        await syncToCoop(trx, ts.ref('post', p.id))
        return p
      })
      return back(ctx, `/posts/${post.id}`, POST_CREATED.published)
    }
    // Unpublished until the upload gate has looked at it; the gate needs the post to load.
    const id = newId('p')
    const file = `${id}.${extOf(mime)}`
    media.write(file, bytes)
    const post = await Post.create({ id, ...fields, imageFile: file, imageMime: mime, status: 'held' })
    // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
    // author notified) by the library.
    const gate = await ts.media.check({ bytes, ref: ts.ref('post', post.id), filename: file })
    const status = GATE_STATUS[gate.verdict] as keyof typeof POST_CREATED
    // Blocked posts go to Coop too: its rules add the strike and keep the record.
    await db.transaction(async (trx) => {
      post.useTransaction(trx)
      await post.merge({ status, gate: { ...gate, matches: undefined } }).save()
      await syncToCoop(trx, ts.ref('post', post.id))
    })
    return back(ctx, `/posts/${post.id}`, POST_CREATED[status])
  }

  async show(ctx: HttpContext) {
    const { params, view, auth } = ctx
    const post = await withAuthor(params.id)
    if (!post?.visibleTo(auth.user)) return notFound(ctx, '<p data-testid="not-available">This post is not available.</p>')
    const comments = await Comment.query().preload('author').where('post_id', post.id).orderBy('created_at')
    return view.render('pages/post', { post, comments, active: await isActive(auth.user) })
  }

  async image({ params, response, auth }: HttpContext) {
    const post = await Post.find(params.id)
    const canSee = post?.imageFile && (post.status === 'published' || (post.authorId === auth.user?.id && post.status !== 'deleted'))
    if (!canSee) return response.notFound('')
    return response.type(post.imageMime!).header('cache-control', 'private, no-store').send(media.read(post.imageFile!))
  }

  async edit(ctx: HttpContext) {
    const post = await Post.find(ctx.params.id)
    if (!editable(post, ctx.auth.user!)) return notFound(ctx)
    return ctx.view.render('pages/edit_post', { post })
  }

  async update(ctx: HttpContext) {
    const { params, request, response, auth } = ctx
    const post = await Post.find(params.id)
    if (!editable(post, auth.user!)) return notFound(ctx)
    const title = request.input('title', '').trim()
    const body = request.input('body', '').trim()
    if (!title || !body) return back(ctx, `/posts/${post.id}/edit`, 'Title and body are required')
    await db.transaction(async (trx) => {
      await Post.query({ client: trx }).where('id', post.id).where('status', 'published').update({ title, body, edited_at: new Date() })
      await syncToCoop(trx, ts.ref('post', post.id))
    })
    return response.redirect(`/posts/${post.id}`)
  }

  async destroy(ctx: HttpContext) {
    const post = await Post.find(ctx.params.id)
    if (!post || post.authorId !== ctx.auth.user!.id) return notFound(ctx)
    if (post.status !== 'deleted') {
      const file = post.imageFile
      await db.transaction(async (trx) => {
        post.useTransaction(trx)
        await post.merge({ status: 'deleted', imageFile: null }).save()
        await syncToCoop(trx, ts.ref('post', post.id))
      })
      if (file) media.delete(file)
    }
    return back(ctx, '/me', 'Post deleted')
  }
}
