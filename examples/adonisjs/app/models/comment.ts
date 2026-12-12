import { beforeCreate, belongsTo, column } from '@adonisjs/lucid/orm'
import type { BelongsTo } from '@adonisjs/lucid/types/relations'
import { newId } from '@tskit-examples/shared/app'

import { CommentSchema } from '#database/schema'
import User from '#models/user'

export default class Comment extends CommentSchema {
  static selfAssignPrimaryKey = true

  @column()
  declare status: 'published' | 'removed' | 'deleted'

  @belongsTo(() => User, { foreignKey: 'authorId' })
  declare author: BelongsTo<typeof User>

  @beforeCreate()
  static assignId(comment: Comment) {
    comment.id ??= newId('c')
  }
}
