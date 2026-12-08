import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { defineConfig } from '@tskit/core';

import { actionInput, isPending, itemTypeInput, planSync, type RemoteOrg, ruleInput, stateFromRemote } from '../src/plan.js';

/** The Forum Example org as the pre-library setup script left it, fetched with sync's own query. */
const forumOrg: RemoteOrg = JSON.parse(readFileSync(new URL('./fixtures/forum-org.json', import.meta.url), 'utf8'));

const forumConfig = defineConfig({
  coop: { url: 'http://localhost:8080' },
  webhookUrl: 'http://localhost:4100/tskit/webhook',
  entities: {
    user: {
      kind: 'user',
      description: 'Forum member account',
      fields: { username: 'string!', bio: 'string', joinedAt: 'datetime!', suspended: 'boolean' },
      roles: { displayName: 'username', createdAt: 'joinedAt' },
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
    remove: { name: 'Remove content', description: 'Hide the post/comment from the forum', on: ['post', 'comment'], undo: 'restore' },
    suspend: { name: 'Suspend user', description: 'Suspend the account (cannot post, comment or report)', on: ['user'], undo: 'unsuspend' },
    warn: { name: 'Warn user', description: 'Send the user an in-app warning', on: ['user', 'post', 'comment'] },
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
});

describe('input mapping', () => {
  it('maps entities to Coop item type inputs', () => {
    expect(itemTypeInput('comment', forumConfig)).toEqual({
      name: 'Comment',
      description: 'Comment on a forum post',
      fields: [
        { name: 'body', type: 'STRING', required: true },
        { name: 'author', type: 'RELATED_ITEM', required: true },
        { name: 'post', type: 'RELATED_ITEM', required: true },
        { name: 'createdAt', type: 'DATETIME', required: true },
        { name: 'url', type: 'URL', required: false },
        { name: 'deleted', type: 'BOOLEAN', required: false },
      ],
      fieldRoles: { creatorId: 'author', threadId: 'post', createdAt: 'createdAt', isDeleted: 'deleted' },
    });
  });

  it('points every action at the one webhook URL and carries the effect name', () => {
    expect(actionInput('warn', forumConfig, { itemTypes: { user: 'U', post: 'P' } })).toEqual({
      name: 'Warn user',
      description: 'Send the user an in-app warning',
      itemTypeIds: ['U', 'P', '<new itemType comment>'],
      callbackUrl: 'http://localhost:4100/tskit/webhook',
      callbackUrlBody: { tskit: { effect: 'warn' } },
      applyUserStrikes: false,
    });
  });

  it('builds rule conditions: one OR-ed leaf per field, text or image-bank signals', () => {
    const ids = { itemTypes: { post: 'P', comment: 'C', photo: 'PH' }, banks: { bad: '7' }, actions: { remove: 'A1', hold: 'A2' }, policies: { spam: 'S' }, enqueueToMrt: 'MRT' };
    const text = ruleInput(forumConfig.rules[0]!, forumConfig, ids);
    expect(text).toMatchObject({ status: 'LIVE', contentTypeIds: ['P', 'C'], actionIds: ['A1'], policyIds: ['S'], tags: ['tskit'] });
    expect(text.conditionSet).toEqual({
      conjunction: 'OR',
      conditions: ['P', 'C'].map((contentTypeId) => ({
        input: { type: 'CONTENT_FIELD', name: 'body', contentTypeId },
        signal: { id: '{"type":"TEXT_MATCHING_CONTAINS_TEXT"}', type: 'TEXT_MATCHING_CONTAINS_TEXT' },
        matchingValues: { strings: ['free-crypto-giveaway'] },
      })),
    });
    const photoConfig = defineConfig({
      ...forumConfig,
      entities: { ...forumConfig.entities, photo: { kind: 'content', fields: { image: 'image', owner: 'ref:user' }, roles: { creatorId: 'owner' } } },
      actions: { ...forumConfig.actions, hold: { name: 'Hold', on: ['photo'], review: true } },
      banks: { bad: { name: 'Bad' } },
      rules: [{ name: 'Graylist', when: { field: 'photo.image', matchesBank: 'bad' }, do: ['hold'], policy: 'spam' }],
    });
    const image = ruleInput(photoConfig.rules[0]!, photoConfig, ids);
    expect(image.conditionSet.conditions).toEqual([
      {
        input: { type: 'CONTENT_FIELD', name: 'image', contentTypeId: 'PH' },
        signal: { id: '{"type":"IMAGE_SIMILARITY_MATCH"}', type: 'IMAGE_SIMILARITY_MATCH' },
        matchingValues: { imageBankIds: ['7'] },
      },
    ]);
    // review actions also enqueue the item for manual review
    expect(image.actionIds).toEqual(['A2', 'MRT']);
  });
});

describe('planSync against the existing Forum org', () => {
  const plan = planSync(forumConfig, forumOrg);

  it('adopts everything by name and only rewires callbacks', () => {
    const summary = plan.changes.map((c) => `${c.op} ${c.kind} ${c.name}`);
    expect(summary).toEqual([
      'update policy Other',
      'update action Remove content',
      'update action Suspend user',
      'update action Warn user',
      'update appeals appeal callback',
      'update ignoreCallback ignore callback',
    ]);
    expect(plan.warnings).toEqual([]);
    const remove = plan.changes.find((c) => c.name === 'Remove content')!;
    expect(remove.diff).toEqual([
      'callbackUrl: http://localhost:4100/webhooks/coop/action/remove-content → http://localhost:4100/tskit/webhook',
      'callbackUrlBody: null → {"tskit":{"effect":"remove"}}',
    ]);
    expect(remove.variables).toMatchObject({ input: { id: '8a6f5b3fa3b', itemTypeIds: ['e8828b88a6f', '8828b88a6f5'] } });
  });

  it('converges: once the changes are applied there is nothing left to do', () => {
    const applied: RemoteOrg = structuredClone(forumOrg);
    applied.org.policies.find((p) => p.name === 'Other')!.policyText = 'Anything else that breaks the community guidelines.';
    for (const a of applied.org.actions) {
      const effect = Object.entries(forumConfig.actions).find(([, v]) => v.name === a.name)?.[0];
      if (effect) Object.assign(a, { callbackUrl: forumConfig.webhookUrl, callbackUrlBody: { tskit: { effect } } });
    }
    applied.org.ignoreCallbackUrl = forumConfig.webhookUrl;
    applied.appealSettings = { appealsCallbackUrl: forumConfig.webhookUrl };
    expect(planSync(forumConfig, applied).changes).toEqual([]);

    const state = stateFromRemote(forumConfig, applied, 'http://localhost:8080');
    expect(state).toMatchObject({
      orgId: forumOrg.org.id,
      itemTypes: { user: '83ddcacc4cc', post: 'e8828b88a6f', comment: '8828b88a6f5' },
      actions: { remove: '8a6f5b3fa3b', suspend: 'a6f5b3fa3bb', warn: '6f5b3fa3bb3' },
      policies: { spam: '828b88a6f5b' },
      rules: { 'Auto-remove crypto giveaway scams': '6b4902433d8' },
      queues: { reports: forumOrg.org.mrtQueues.find((q) => q.name === 'Forum reports')!.id },
    });
    expect(state.publicSigningKey).toContain('BEGIN PUBLIC KEY');
  });

  it('flags drift in rule conditions and field definitions', () => {
    const drifted: RemoteOrg = structuredClone(forumOrg);
    drifted.org.rules[0]!.conditionSet.conditions[0]!.matchingValues!.strings = ['something-else'];
    drifted.org.itemTypes.find((t) => t.name === 'Post')!.baseFields!.pop();
    const kinds = planSync(forumConfig, drifted).changes.map((c) => `${c.kind} ${c.name}`);
    expect(kinds).toContain('rule Auto-remove crypto giveaway scams');
    expect(kinds).toContain('itemType Post');
  });
});

describe('planSync against an empty org', () => {
  const empty: RemoteOrg = {
    me: { id: 'admin' },
    org: {
      id: 'o', name: 'New', publicSigningKey: 'k', hasAppealsEnabled: false, ignoreCallbackUrl: null, userStrikeThresholds: [],
      itemTypes: [{ __typename: 'UserItemType', id: 'U', name: 'User', isDefaultUserType: true, baseFields: [], schemaFieldRoles: {} }],
      actions: [{ __typename: 'EnqueueToMrtAction', id: 'MRT', name: 'Enqueue Item to Manual Review' }],
      policies: [], rules: [], mrtQueues: [],
    },
    hashBanks: [],
    appealSettings: null,
  };
  const config = defineConfig({ ...forumConfig, queues: { appeals: { name: 'Appeals', appeals: true }, extra: { name: 'Extra' }, reports: { name: 'Reports', default: true } }, strikes: [{ threshold: 3, do: ['suspend'] }] });
  const plan = planSync(config, empty);

  it('creates in dependency stages, with placeholders for ids that do not exist yet', () => {
    const byStage = (s: number) => plan.changes.filter((c) => c.stage === s).map((c) => `${c.op} ${c.kind} ${c.key}`);
    expect(byStage(1)).toEqual([
      'update itemType user',
      'create itemType post',
      'create itemType comment',
      'create policy spam',
      'create policy harassment',
      'create policy hate',
      'create policy other',
    ]);
    expect(byStage(2)).toEqual(['create action remove', 'create action suspend', 'create action warn']);
    const stage3 = byStage(3);
    // the default queue is created first so Coop makes it the default
    expect(stage3.filter((c) => c.includes('queue'))).toEqual(['create queue reports', 'create queue appeals', 'create queue extra']);
    expect(stage3).toEqual(expect.arrayContaining(['create rule Auto-remove crypto giveaway scams', 'update appeals enabled', 'update strikes thresholds']));
    const action = plan.changes.find((c) => c.kind === 'action')!;
    expect((action.variables.input as { itemTypeIds: string[] }).itemTypeIds.every(isPending)).toBe(true);
    const strikes = plan.changes.find((c) => c.kind === 'strikes')!;
    expect(strikes.variables).toEqual({ input: { thresholds: [{ threshold: 3, actions: ['<new action suspend>'] }] } });
    expect(plan.changes.find((c) => c.kind === 'queue')!.variables.input).toMatchObject({ userIds: ['admin'], isAppealsQueue: false });
  });

  it('refuses to write a state file while anything is missing', () => {
    expect(() => stateFromRemote(config, empty, 'x')).toThrow(/missing: item type post/);
  });
});
