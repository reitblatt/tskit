import { withAuthFinder } from '@adonisjs/auth/mixins/lucid'
import { compose } from '@adonisjs/core/helpers'
import hash from '@adonisjs/core/services/hash'
import { beforeCreate, column } from '@adonisjs/lucid/orm'
import { newId } from '@tskit-examples/shared/app'

import { UserSchema } from '#database/schema'

const AuthFinder = withAuthFinder(() => hash.use('scrypt'), { uids: ['username'], passwordColumnName: 'passwordHash' })

/** `suspendedAt` is set by the `suspend` effect and cleared by `unsuspend`. */
export default class User extends compose(UserSchema, AuthFinder) {
  static selfAssignPrimaryKey = true

  @column({ serializeAs: null })
  declare passwordHash: string

  @beforeCreate()
  static assignId(user: User) {
    user.id ??= newId('u')
  }
}
