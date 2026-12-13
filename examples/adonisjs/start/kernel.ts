import router from '@adonisjs/core/services/router'
import server from '@adonisjs/core/services/server'

server.errorHandler(() => import('#exceptions/handler'))

server.use([])

router.use([
  // Adonis's bodyparser on every route but tskit's, which read their own bodies.
  () => import('@tskit/adonisjs/bodyparser_middleware'),
  () => import('@adonisjs/session/session_middleware'),
  () => import('@adonisjs/auth/initialize_auth_middleware'),
  () => import('#middleware/silent_auth_middleware'),
  () => import('#middleware/view_context_middleware'),
])

export const middleware = router.named({
  auth: () => import('#middleware/auth_middleware'),
})
