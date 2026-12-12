import type { HttpContext } from '@adonisjs/core/http'

/** Redirects carry a flash message as `?flash=<text>`, shown by the layout. */
export const back = ({ response }: HttpContext, path: string, flash?: string) =>
  response.redirect(flash ? `${path}${path.includes('?') ? '&' : '?'}flash=${encodeURIComponent(flash)}` : path)

export const notFound = ({ response, view }: HttpContext, body = '<p>Not found.</p>') => {
  response.status(404)
  return view.render('pages/message', { title: 'Not found', body })
}
