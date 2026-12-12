// The app's tables. tskit's come from `ts.storage.migrate()` (server.js).
export const up = (knex) =>
  knex.schema
    .createTable('users', (t) => {
      t.text('id').primary();
      t.text('username').notNullable().unique();
      t.text('password_hash').notNullable();
      t.text('bio').notNullable().defaultTo('');
      t.text('created_at').notNullable();
      t.text('suspended_at'); // set by the suspend effect
    })
    .createTable('posts', (t) => {
      t.text('id').primary();
      t.text('author_id').notNullable().references('users.id');
      t.text('title').notNullable();
      t.text('body').notNullable();
      t.text('image_file'); // under DATA_DIR/media; null without an image or once deleted
      t.text('image_mime');
      // published | held (author only) | blocked (upload gate) | removed | deleted (by its author)
      t.text('status').notNullable();
      t.jsonb('gate'); // the upload gate's result
      t.text('created_at').notNullable();
      t.text('edited_at');
    })
    .createTable('comments', (t) => {
      t.text('id').primary();
      t.text('post_id').notNullable().references('posts.id');
      t.text('author_id').notNullable().references('users.id');
      t.text('body').notNullable();
      t.text('status').notNullable(); // published | removed | deleted
      t.text('created_at').notNullable();
    });

export const down = (knex) => knex.schema.dropTable('comments').dropTable('posts').dropTable('users');
