import { ExceptionHandler, type HttpContext } from '@adonisjs/core/http'
import type { StatusPageRange, StatusPageRenderer } from '@adonisjs/core/types/http'

export default class HttpExceptionHandler extends ExceptionHandler {
  protected debug = false
  protected renderStatusPages = true
  protected statusPages: Record<StatusPageRange, StatusPageRenderer> = {
    '404': (_error, { view }) => view.render('pages/message', { title: 'Not found', body: '<p>Not found.</p>' }),
    '500..599': (_error, { view }) => view.render('pages/message', { title: 'Error', body: '<p>Internal error.</p>' }),
  }

  async handle(error: unknown, ctx: HttpContext) {
    // The multipart stream's own limit (an image far over MAX_IMAGE_BYTES).
    if ((error as { code?: string }).code === 'E_REQUEST_ENTITY_TOO_LARGE' && ctx.request.url() === '/posts') {
      return ctx.response.redirect(`/?flash=${encodeURIComponent('Images must be under 10 MB')}`)
    }
    return super.handle(error, ctx)
  }
}
