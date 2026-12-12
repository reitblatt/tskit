import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'
import { validSignup } from '@tskit-examples/shared/app'

import { syncToCoop } from '#jobs/sync_to_coop'
import User from '#models/user'

export default class AuthController {
  showSignup({ view }: HttpContext) {
    return view.render('pages/auth', { signup: true })
  }

  async signup({ request, response, view, auth }: HttpContext) {
    const { username, password, bio } = request.only(['username', 'password', 'bio'])
    if (!validSignup(username, password)) {
      response.status(400)
      return view.render('pages/auth', { signup: true, error: 'Invalid username or password' })
    }
    if (await User.findBy('username', username)) {
      response.status(409)
      return view.render('pages/auth', { signup: true, error: 'Username taken' })
    }
    const user = await db.transaction(async (trx) => {
      const u = await User.create({ username, passwordHash: password, bio: (bio ?? '').slice(0, 200) }, { client: trx })
      await syncToCoop(trx, { entity: 'user', id: u.id })
      return u
    })
    await auth.use('web').login(user)
    return response.redirect('/')
  }

  showLogin({ view }: HttpContext) {
    return view.render('pages/auth', { signup: false })
  }

  async login({ request, response, view, auth }: HttpContext) {
    const { username, password } = request.only(['username', 'password'])
    try {
      await auth.use('web').login(await User.verifyCredentials(username ?? '', password ?? ''))
    } catch {
      response.status(401)
      return view.render('pages/auth', { signup: false, error: 'Wrong username or password' })
    }
    return response.redirect('/')
  }

  async logout({ response, auth }: HttpContext) {
    await auth.use('web').logout()
    return response.redirect('/')
  }
}
