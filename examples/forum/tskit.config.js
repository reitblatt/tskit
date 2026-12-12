import { defineConfig } from '@tskit/core';

const appUrl = (process.env.APP_URL ?? `http://localhost:${process.env.PORT ?? 4100}`).replace(/\/$/, '');

export default defineConfig({
  coop: {
    url: process.env.COOP_URL ?? 'http://localhost:8080',
    uiUrl: process.env.COOP_UI_URL ?? 'http://localhost:3000',
    apiKey: process.env.COOP_API_KEY,
  },
  webhookUrl: `${appUrl}/tskit/webhook`,
  entities: {
    user: {
      kind: 'user',
      description: 'Forum member account',
      fields: { username: 'string!', bio: 'string', joinedAt: 'datetime!', suspended: 'boolean' },
      roles: { displayName: 'username', createdAt: 'joinedAt' },
      // A suspension the forum records isn't news to a moderator reviewing the account.
      unversioned: ['suspended'],
    },
    post: {
      kind: 'content',
      description: 'Top-level forum post',
      fields: { title: 'string!', body: 'string!', author: 'ref:user!', createdAt: 'datetime!', url: 'url', deleted: 'boolean' },
      roles: { displayName: 'title', creatorId: 'author', createdAt: 'createdAt', isDeleted: 'deleted' },
    },
    comment: {
      kind: 'content',
      description: 'Comment on a forum post',
      fields: { body: 'string!', author: 'ref:user!', post: 'ref:post!', createdAt: 'datetime!', url: 'url', deleted: 'boolean' },
      roles: { creatorId: 'author', threadId: 'post', createdAt: 'createdAt', isDeleted: 'deleted' },
    },
  },
  policies: {
    spam: { name: 'Spam', type: 'SPAM', text: 'No unsolicited advertising, scams or repetitive content.' },
    harassment: { name: 'Harassment', type: 'HARRASSMENT', text: 'No targeted abuse, threats or bullying of other members.' },
    hate: { name: 'Hate speech', type: 'HATE', text: 'No attacks on people based on protected characteristics.' },
    other: { name: 'Other', text: 'Anything else that breaks the community guidelines.' },
  },
  actions: {
    remove: {
      name: 'Remove content',
      description: 'Hide the post/comment from the forum',
      on: ['post', 'comment'],
      undo: 'restore',
      state: 'removed',
      label: 'Content removed',
      message: '{actor} removed {target} for violating {policies}.',
    },
    suspend: {
      name: 'Suspend user',
      description: 'Suspend the account (cannot post, comment or report)',
      on: ['user'],
      undo: 'unsuspend',
      state: 'suspended',
      label: 'Account suspended',
      message: 'Your account was suspended for violating {policies}.',
    },
    warn: {
      name: 'Warn user',
      description: 'Send the user an in-app warning',
      on: ['user', 'post', 'comment'],
      label: 'Warning',
      message: 'Warning from the moderators about {target}: please follow our rules on {policies}.',
    },
  },
  rules: [
    {
      name: 'Auto-remove crypto giveaway scams',
      description: 'Known scam phrase in a post or comment body',
      when: { field: ['post.body', 'comment.body'], containsAny: ['free-crypto-giveaway'] },
      do: ['remove'],
      policy: 'spam',
    },
  ],
  queues: {
    reports: { name: 'Forum reports', default: true },
    appeals: { name: 'Forum appeals', appeals: true, default: true },
  },
  appeals: { enabled: true },
  notifications: { links: { appeal: '/account', reports: '/reports' } },
});
