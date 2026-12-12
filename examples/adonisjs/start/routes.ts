import env from '#start/env'
import router from '@adonisjs/core/services/router'

import { middleware } from '#start/kernel'

const AuthController = () => import('#controllers/auth_controller')
const CommentsController = () => import('#controllers/comments_controller')
const DebugController = () => import('#controllers/debug_controller')
const PostsController = () => import('#controllers/posts_controller')
const TskitController = () => import('#controllers/tskit_controller')
const UsersController = () => import('#controllers/users_controller')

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
  .use([middleware.auth(), middleware.active()])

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

router.get('/media/:file', [TskitController, 'media'])

router
  .group(() => {
    router.post('/webhook', [TskitController, 'webhook'])
    router.any('/api/*', [TskitController, 'api'])
    router.get('/ui/*', [TskitController, 'ui'])
  })
  .prefix('/tskit')

if (env.get('ENABLE_DEBUG_ROUTES', false)) {
  router.get('/_debug/items/:entity/:id', [DebugController, 'item'])
}
