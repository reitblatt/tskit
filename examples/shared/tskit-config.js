// The reference app's Coop setup, the same for every framework example. Each example's
// tskit.config.js is `export default appConfig('<framework>')`: the webhook URL follows its port,
// and `tskit sync` keeps its Coop ids in its own .tskit/state.json.
import { defineConfig } from '@tskit/core';

import { framework } from './frameworks.js';

export const SEEDS = { knownBad: 'tskit-examples/known-bad/1', needsReview: 'tskit-examples/needs-review/1' };

// Seed images are generated patterns, "known bad" only because the bank says so. Loaded lazily:
// only `tskit sync` needs the bytes.
const seed = (id) => ({ id, bytes: async () => (await import('./images.js')).seedImage(id) });

const removed = '{actor} removed {target} for violating {policies}.';

export function appConfig(name) {
  const port = process.env.PORT ?? framework(name).port;
  const appUrl = (process.env.APP_URL ?? `http://localhost:${port}`).replace(/\/$/, '');
  return defineConfig({
    coop: {
      url: process.env.COOP_URL ?? 'http://localhost:8080',
      uiUrl: process.env.COOP_UI_URL ?? 'http://localhost:3000',
      apiKey: process.env.COOP_API_KEY,
    },
    hma: { url: process.env.HMA_URL ?? 'http://localhost:9876' },
    webhookUrl: `${appUrl}/tskit/webhook`,
    entities: {
      user: {
        kind: 'user',
        description: 'Member account',
        fields: { username: 'string!', bio: 'string', joinedAt: 'datetime!', suspended: 'boolean' },
        roles: { displayName: 'username', createdAt: 'joinedAt' },
        // A suspension the app records isn't news to a moderator reviewing the account.
        unversioned: ['suspended'],
      },
      post: {
        kind: 'content',
        description: 'Post with an optional image',
        fields: { title: 'string!', body: 'string!', image: 'image', author: 'ref:user!', createdAt: 'datetime!', url: 'url', deleted: 'boolean' },
        roles: { displayName: 'title', creatorId: 'author', createdAt: 'createdAt', isDeleted: 'deleted' },
      },
      comment: {
        kind: 'content',
        description: 'Comment on a post',
        fields: { body: 'string!', author: 'ref:user!', post: 'ref:post!', createdAt: 'datetime!', url: 'url', deleted: 'boolean' },
        roles: { creatorId: 'author', threadId: 'post', createdAt: 'createdAt', isDeleted: 'deleted' },
        // A decision about a comment its author already deleted is a no-op: no record, no notice.
        // Posts keep the default (`record`): the author of a deleted post still learns about it.
        whenDeleted: 'ignore',
      },
    },
    policies: {
      spam: { name: 'Spam', type: 'SPAM', text: 'No unsolicited advertising, scams or repetitive content.' },
      harassment: { name: 'Harassment', type: 'HARRASSMENT', text: 'No targeted abuse, threats or bullying of other members.' },
      hate: { name: 'Hate speech', type: 'HATE', text: 'No attacks on people based on protected characteristics.' },
      prohibited: { name: 'Prohibited imagery', text: 'Images matching known prohibited content.' },
      sensitive: { name: 'Sensitive imagery', text: 'Images that need a human look before they are shown.' },
      other: { name: 'Other', text: 'Anything else that breaks the community guidelines.' },
    },
    actions: {
      remove: {
        name: 'Remove content',
        description: 'Hide the post or comment and notify its author',
        on: ['post', 'comment'],
        strikes: true,
        undo: 'restore',
        state: 'removed',
        label: 'Content removed',
        message: removed,
      },
      ban: {
        name: 'Remove and ban image',
        description: "Remove the post and add its image to the known-bad bank, so re-uploads are blocked",
        on: ['post'],
        strikes: true,
        bank: 'knownBad',
        then: 'remove',
        undo: 'restore',
        state: 'removed',
        label: 'Content removed',
        message: removed,
      },
      hold: {
        name: 'Hold for review',
        description: 'Quarantine: visible only to its author until a moderator decides',
        on: ['post'],
        review: true,
        undo: 'approve',
        appealable: false,
        state: 'held',
        message: 'We are reviewing {target}; until then only you can see it.',
      },
      approve: { name: 'Approve post', description: 'Publish or restore the post', on: ['post'], message: '{actor} approved {target}; it is now public.' },
      suspend: {
        name: 'Suspend user',
        description: 'Suspend the account (on a post or comment: its author). Cannot post, comment or report',
        on: ['user', 'post', 'comment'],
        target: 'creator',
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
    banks: {
      knownBad: { name: 'Known-bad images', description: 'Confirmed prohibited images: block on upload', seed: [seed(SEEDS.knownBad)] },
      needsReview: { name: 'Needs-review images', description: 'Graylist: hold for human review', seed: [seed(SEEDS.needsReview)] },
    },
    rules: [
      {
        name: 'Auto-remove crypto giveaway scams',
        description: 'Known scam phrase in a post or comment body',
        when: { field: ['post.body', 'comment.body'], containsAny: ['free-crypto-giveaway'] },
        do: ['remove'],
        policy: 'spam',
      },
      {
        name: 'Known-bad image match',
        description: 'Image matches the known-bad bank: remove (the upload gate already blocks it)',
        when: { field: 'post.image', matchesBank: 'knownBad' },
        do: ['remove'],
        policy: 'prohibited',
      },
      {
        name: 'Needs-review image match',
        description: 'Image matches the graylist bank: hold and send to review',
        when: { field: 'post.image', matchesBank: 'needsReview' },
        do: ['hold'],
        policy: 'sensitive',
      },
      {
        // Real apps would use a text bank or a classifier.
        name: 'Solicitation terms',
        description: 'Post body solicits payment: hold and send to review',
        when: { field: 'post.body', containsAny: ['dm for prices', 'cash app me'] },
        do: ['hold'],
        policy: 'spam',
      },
    ],
    queues: {
      reports: { name: 'Reports', description: 'Held posts and user reports', default: true },
      appeals: { name: 'Appeals', appeals: true, default: true },
    },
    strikes: [{ threshold: 3, do: ['suspend'] }],
    appeals: { enabled: true },
    media: { gate: { block: ['knownBad'], hold: ['needsReview'], onError: 'hold', release: 'approve' } },
    notifications: { links: { appeal: '/account', reports: '/reports' } },
  });
}
