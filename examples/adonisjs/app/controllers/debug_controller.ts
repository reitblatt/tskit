import type { HttpContext } from '@adonisjs/core/http'
import { debugItem } from '@tskit-examples/shared/debug'

import Comment from '#models/comment'
import Post from '#models/post'
import User from '#models/user'
import ts from '#services/trust_safety'

const rows: Record<string, (id: string) => Promise<{ status: string; owner: string; gate?: unknown } | undefined>> = {
  post: async (id) => {
    const p = await Post.find(id)
    return p ? { status: p.status, owner: p.authorId, gate: p.gate } : undefined
  },
  comment: async (id) => {
    const c = await Comment.find(id)
    return c ? { status: c.status, owner: c.authorId } : undefined
  },
  user: async (id) => {
    const u = await User.find(id)
    return u ? { status: u.suspendedAt ? 'suspended' : 'active', owner: u.id } : undefined
  },
}

/** Introspection for the E2E suite (async Coop round trips). Only with ENABLE_DEBUG_ROUTES=1. */
export default class DebugController {
  async item({ params, response }: HttpContext) {
    const row = Object.hasOwn(rows, params.entity) ? await rows[params.entity](params.id) : undefined
    if (!row) return response.notFound({ error: 'Not found' })
    return debugItem(ts, ts.ref(params.entity, params.id), row)
  }
}
