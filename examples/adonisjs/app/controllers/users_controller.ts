import type { HttpContext } from '@adonisjs/core/http'

import { notFound } from '#controllers/redirects'
import Post from '#models/post'
import User from '#models/user'
import ts from '#services/trust_safety'

export default class UsersController {
  async show(ctx: HttpContext) {
    const profileUser = await User.findBy('username', ctx.params.username)
    if (!profileUser) return notFound(ctx, '<p>No such user.</p>')
    const posts = await Post.query().preload('author').where('author_id', profileUser.id).where('status', 'published').orderBy('created_at', 'desc')
    return ctx.view.render('pages/profile', { profileUser, posts })
  }

  /** "My posts": every own post but deleted ones, with the decision its author can appeal, or has appealed. */
  async myPosts({ view, auth }: HttpContext) {
    const posts = await Post.query().where('author_id', auth.user!.id).whereNot('status', 'deleted').orderBy('created_at', 'desc')
    const decisions = new Map()
    for (const p of posts) decisions.set(p.id, (await ts.status(ts.ref('post', p.id))).enforcements.find((e) => e.canAppeal || e.appeal))
    return view.render('pages/my_posts', { posts, decisions })
  }

  // Reports, notifications and appeals are @tskit/ui elements talking to /tskit/api.
  reports({ view }: HttpContext) {
    return view.render('pages/element', { title: 'My reports', element: 'ts-my-reports' })
  }

  notifications({ view }: HttpContext) {
    return view.render('pages/element', { title: 'Notifications', element: 'ts-notifications', attributes: { 'mark-read': true, 'empty-text': 'No notifications.' } })
  }

  account({ view }: HttpContext) {
    return view.render('pages/element', {
      title: 'Account',
      subheading: 'Moderation decisions about you',
      element: 'ts-appeal-form',
      attributes: { 'empty-text': 'None. Keep it up!' },
    })
  }
}
