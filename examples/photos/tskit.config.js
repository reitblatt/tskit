import { defineConfig } from '@tskit/core';

import { renderPattern, toPng } from './scripts/images.js';
import seeds from './scripts/seed-images.json' with { type: 'json' };

const appUrl = (process.env.APP_URL ?? `http://localhost:${process.env.PORT ?? 4200}`).replace(/\/$/, '');
// Seed images are generated patterns; "known bad" only because the bank says so.
const seed = (id) => ({ id, bytes: () => toPng(renderPattern(id)) });
const removed = '{actor} removed {target} for violating {policies}.';

export default defineConfig({
  coop: {
    url: process.env.COOP_URL ?? 'http://localhost:8080',
    uiUrl: process.env.COOP_UI_URL ?? 'http://localhost:3000',
    apiKey: process.env.COOP_API_KEY,
  },
  hma: { url: process.env.HMA_URL ?? 'http://localhost:9876' },
  webhookUrl: `${appUrl}/tskit/webhook`,
  entities: {
    user: { kind: 'user', fields: { name: 'string', joinedAt: 'datetime' }, roles: { displayName: 'name', createdAt: 'joinedAt' } },
    photo: {
      kind: 'content',
      description: 'A photo with caption uploaded by a user',
      fields: { image: 'image!', caption: 'string', owner: 'ref:user!', uploadedAt: 'datetime!', deleted: 'boolean' },
      roles: { displayName: 'caption', creatorId: 'owner', createdAt: 'uploadedAt', isDeleted: 'deleted' },
      // A decision about a photo its owner already deleted is a no-op: no record, no notice.
      whenDeleted: 'ignore',
    },
  },
  policies: {
    prohibited: { name: 'Prohibited imagery', text: 'Images matching known prohibited content.' },
    sensitive: { name: 'Sensitive imagery', text: 'Images that need a human look before they are shown.' },
    spam: { name: 'Spam and scams', text: 'Commercial spam, scams, solicitations in captions.' },
  },
  actions: {
    remove: {
      name: 'Remove photo',
      description: 'Take the photo down and notify the uploader',
      on: ['photo'],
      strikes: true,
      undo: 'restore',
      state: 'removed',
      label: 'Photo removed',
      message: removed,
    },
    ban: {
      name: 'Remove photo and ban image',
      description: 'Take down + add image to the known-bad bank so re-uploads are blocked',
      on: ['photo'],
      strikes: true,
      bank: 'knownBad',
      then: 'remove',
      undo: 'restore',
      state: 'removed',
      label: 'Photo removed',
      message: removed,
    },
    hold: {
      name: 'Hold photo for review',
      description: 'Quarantine: visible only to the uploader until a moderator decides',
      on: ['photo'],
      review: true,
      undo: 'approve',
      appealable: false,
      state: 'held',
      message: 'We are reviewing {target}; until then only you can see it.',
    },
    approve: { name: 'Approve photo', description: 'Publish / restore the photo', on: ['photo'], message: '{actor} approved {target}; it is now public.' },
    suspend: {
      name: 'Suspend uploader',
      description: 'Suspend the uploading account',
      on: ['photo', 'user'],
      target: 'creator',
      undo: 'unsuspend',
      state: 'suspended',
      label: 'Account suspended',
      message: 'Your account was suspended for violating {policies}.',
    },
  },
  banks: {
    knownBad: { name: 'Photos known-bad', description: 'Confirmed prohibited images: block on upload', seed: [seed(seeds['known-bad-1'])] },
    needsReview: { name: 'Photos needs-review', description: 'Graylist: hold for human review', seed: [seed(seeds['needs-review-1'])] },
  },
  rules: [
    {
      name: 'Known-bad image match',
      description: 'Image matches the known-bad hash bank: remove (the app already blocks this pre-publish)',
      when: { field: 'photo.image', matchesBank: 'knownBad' },
      do: ['remove'],
      policy: 'prohibited',
    },
    {
      name: 'Needs-review image match',
      description: 'Image matches the graylist bank: hold and send to review',
      when: { field: 'photo.image', matchesBank: 'needsReview' },
      do: ['hold'],
      policy: 'sensitive',
    },
    {
      // Real apps would use a text bank or a classifier.
      name: 'Caption review terms',
      description: 'Caption contains solicitation terms: hold and send to review',
      when: { field: 'photo.caption', containsAny: ['dm for prices', 'free crypto', 'cash app me'] },
      do: ['hold'],
      policy: 'spam',
    },
  ],
  queues: {
    review: { name: 'Photo review', description: 'Held photos and user reports', default: true },
    appeals: { name: 'Photo appeals', description: 'Uploader appeals', appeals: true, default: true },
  },
  strikes: [{ threshold: 3, do: ['suspend'] }],
  appeals: { enabled: true },
  media: { gate: { block: ['knownBad'], hold: ['needsReview'], onError: 'hold', release: 'approve' } },
  notifications: { links: { appeal: '/me' } },
});
