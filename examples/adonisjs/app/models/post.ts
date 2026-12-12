import { beforeCreate, belongsTo, column } from '@adonisjs/lucid/orm'
import type { BelongsTo } from '@adonisjs/lucid/types/relations'
import { newId } from '@tskit-examples/shared/app'

import { PostSchema } from '#database/schema'
import User from '#models/user'

/** `held`: author only, until the upload gate or a moderator lets it through. `blocked`: the upload gate refused its image. */
export type PostStatus = 'published' | 'held' | 'blocked' | 'removed' | 'deleted'

/** `imageFile` is under DATA_DIR/media, null without an image or once deleted. */
export default class Post extends PostSchema {
  static selfAssignPrimaryKey = true

  @column()
  declare status: PostStatus

  /** The upload gate's result, without its matches. */
  @column({ prepare: (v) => (v == null ? null : JSON.stringify(v)) })
  declare gate: Record<string, unknown> | null

  @belongsTo(() => User, { foreignKey: 'authorId' })
  declare author: BelongsTo<typeof User>

  @beforeCreate()
  static assignId(post: Post) {
    post.id ??= newId('p')
  }

  /** Readers see published posts and placeholders for removed and deleted ones; authors also see their held and blocked posts. */
  visibleTo(user?: User) {
    return this.authorId === user?.id || !['held', 'blocked'].includes(this.status)
  }
}
