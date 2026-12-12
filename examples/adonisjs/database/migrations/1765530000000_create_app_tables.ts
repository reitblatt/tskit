import { BaseSchema } from '@adonisjs/lucid/schema'

export default class extends BaseSchema {
  async up() {
    this.schema.createTable('users', (table) => {
      table.text('id').primary()
      table.text('username').notNullable().unique()
      table.text('password_hash').notNullable()
      table.text('bio').notNullable().defaultTo('')
      table.timestamp('created_at', { useTz: true }).notNullable()
      table.timestamp('suspended_at', { useTz: true })
    })
    this.schema.createTable('posts', (table) => {
      table.text('id').primary()
      table.text('author_id').notNullable().references('users.id')
      table.text('title').notNullable()
      table.text('body').notNullable()
      table.text('image_file')
      table.text('image_mime')
      table.text('status').notNullable()
      table.jsonb('gate')
      table.timestamp('created_at', { useTz: true }).notNullable()
      table.timestamp('edited_at', { useTz: true })
      table.index(['author_id', 'created_at'])
      table.index(['status', 'created_at'])
    })
    this.schema.createTable('comments', (table) => {
      table.text('id').primary()
      table.text('post_id').notNullable().references('posts.id')
      table.text('author_id').notNullable().references('users.id')
      table.text('body').notNullable()
      table.text('status').notNullable()
      table.timestamp('created_at', { useTz: true }).notNullable()
      table.index(['post_id', 'created_at'])
      table.index(['author_id', 'created_at'])
    })
  }

  async down() {
    this.schema.dropTable('comments')
    this.schema.dropTable('posts')
    this.schema.dropTable('users')
  }
}
