import env from '#start/env'
import type { HttpContext } from '@adonisjs/core/http'
import router from '@adonisjs/core/services/router'
import { requireActive, tskitRoutes } from '@tskit/adonisjs'

import ts from '#services/trust_safety'
import { middleware } from '#start/kernel'

const AuthController = () => import('#controllers/auth_controller')
const CommentsController = () => import('#controllers/comments_controller')
const DebugController = () => import('#controllers/debug_controller')
const PostsController = () => import('#controllers/posts_controller')
const MediaController = () => import('#controllers/media_controller')
const UsersController = () => import('#controllers/users_controller')

const getUser = ({ auth }: HttpContext) => auth.user && { id: auth.user.id }
/** The suspension gate: posting, commenting and editing need an active account. */
const active = requireActive(ts, {
  getUser,
  onBlocked: ({ view }) => view.render('pages/message', { title: 'Suspended', body: '<p>Your account is suspended.</p>' }),
})

router.get('/healthz', () => ({ ok: true }))

router.get('/signup', [AuthController, 'showSignup'])
router.post('/signup', [AuthController, 'signup'])
router.get('/login', [AuthController, 'showLogin'])
router.post('/login', [AuthController, 'login'])
router.post('/logout', [AuthController, 'logout'])

router.get('/', [PostsController, 'index'])
router.get('/posts/:id', [PostsController, 'show'])
router.get('/posts/:id/image', [PostsController, 'image'])
router.get('/users/:username', [UsersController, 'show'])

router
  .group(() => {
    router.post('/posts', [PostsController, 'store'])
    router.get('/posts/:id/edit', [PostsController, 'edit'])
    router.post('/posts/:id/edit', [PostsController, 'update'])
    router.post('/posts/:id/comments', [CommentsController, 'store'])
  })
  .use([middleware.auth(), active])

router
  .group(() => {
    router.post('/posts/:id/delete', [PostsController, 'destroy'])
    router.post('/comments/:id/delete', [CommentsController, 'destroy'])
    router.get('/me', [UsersController, 'myPosts'])
    router.get('/reports', [UsersController, 'reports'])
    router.get('/notifications', [UsersController, 'notifications'])
    router.get('/account', [UsersController, 'account'])
  })
  .use(middleware.auth())

router.get('/media/:file', [MediaController, 'show'])

// Coop's webhook, the JSON API of the @tskit/ui elements and their bundle, under /tskit.
tskitRoutes(router, ts, { getUser })

if (env.get('ENABLE_DEBUG_ROUTES', false)) {
  router.get('/_debug/items/:entity/:id', [DebugController, 'item'])
}
