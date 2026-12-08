// Idempotent provisioning of the "Photos Example" org in Coop (+ seeding its HMA banks).
// Run: pnpm setup:coop   (needs .env with COOP_API_KEY, COOP_ADMIN_EMAIL, COOP_ADMIN_PASSWORD)
//
// [glue] Everything here is GraphQL that the Coop UI uses; none of it is documented as an API.
// Each step is "find by name, create if missing, update if drifted" because Coop has no
// declarative config / upsert.
import fs from 'node:fs';
import path from 'node:path';
import { CoopGraphql } from '../src/ts/coopGraphql.js';
import { env, COOP_CONFIG_PATH } from '../src/config.js';
import { renderPattern, toPng } from './images.js';
import * as hma from '../src/ts/hma.js';

const E = env();
const gql = new CoopGraphql({ baseUrl: E.coopUrl, email: E.coopAdminEmail, password: E.coopAdminPassword });
const log = (...a) => console.log('[setup]', ...a);
const ACTION_WEBHOOK = `${E.appUrl}/webhooks/coop/action`;

const prev = fs.existsSync(COOP_CONFIG_PATH) ? JSON.parse(fs.readFileSync(COOP_CONFIG_PATH, 'utf8')) : {};

function unwrap(result, what) {
  if (!result?.data) throw new Error(`${what} failed: ${JSON.stringify(result)}`);
  return result.data;
}

const { me, myOrg } = await gql.request(`{
  me { id email }
  myOrg {
    id name publicSigningKey hasAppealsEnabled ignoreCallbackUrl
    itemTypes { __typename ... on ItemTypeBase { id name } ... on UserItemType { isDefaultUserType schemaFieldRoles { displayName } } }
    actions { __typename ... on ActionBase { id name } ... on CustomAction { callbackUrl } }
    policies { id name }
    mrtQueues { id name isDefaultQueue isAppealsQueue }
    rules { id name status }
  }
}`);
const { hashBanks } = await gql.request(`{ hashBanks { id name hma_name } }`);
log(`org ${myOrg.name} (${myOrg.id}) as ${me.email}`);

// ---------------------------------------------------------------- item types
const userType = myOrg.itemTypes.find((t) => t.__typename === 'UserItemType' && t.isDefaultUserType);
if (!userType) throw new Error('org has no default user item type');

// The org's default User type ships with no displayName role, so the review console shows uploaders
// as raw ids. Give it one (and a createdAt) so moderators see usernames.
if (!userType.schemaFieldRoles?.displayName) await gql.request(
  `mutation($i: UpdateUserItemTypeInput!) { updateUserItemType(input: $i) { __typename } }`,
  {
    i: {
      id: userType.id,
      fields: [
        { name: 'name', type: 'STRING', required: false },
        { name: 'joinedAt', type: 'DATETIME', required: false },
      ],
      fieldRoles: { displayName: 'name', createdAt: 'joinedAt' },
    },
  },
);

const photoFields = [
  { name: 'image', type: 'IMAGE', required: true },
  { name: 'caption', type: 'STRING', required: false },
  { name: 'owner', type: 'RELATED_ITEM', required: true },
  { name: 'uploadedAt', type: 'DATETIME', required: true },
];
const photoRoles = { displayName: 'caption', creatorId: 'owner', createdAt: 'uploadedAt' };
let photoType = myOrg.itemTypes.find((t) => t.name === 'Photo');
if (!photoType) {
  const r = await gql.request(
    `mutation($i: CreateContentItemTypeInput!) { createContentItemType(input: $i) {
      __typename ... on MutateContentTypeSuccessResponse { data { id name } } } }`,
    { i: { name: 'Photo', description: 'A photo with caption uploaded by a user', fields: photoFields, fieldRoles: photoRoles } },
  );
  photoType = unwrap(r.createContentItemType, 'createContentItemType');
  log('created item type Photo', photoType.id);
}

// ---------------------------------------------------------------- policies
const wantedPolicies = [
  { name: 'Prohibited imagery', policyText: 'Images matching known prohibited content.' },
  { name: 'Sensitive imagery', policyText: 'Images that need a human look before they are shown.' },
  { name: 'Spam and scams', policyText: 'Commercial spam, scams, solicitations in captions.' },
];
const policies = {};
for (const p of wantedPolicies) {
  let existing = myOrg.policies.find((x) => x.name === p.name);
  if (!existing) {
    const r = await gql.request(
      `mutation($p: [AddPolicyInput!]!) { addPolicies(policies: $p) { policies { id name } failures } }`,
      { p: [p] },
    );
    existing = r.addPolicies.policies[0];
    if (!existing) throw new Error(`addPolicies failed: ${JSON.stringify(r)}`);
    log('created policy', p.name);
  }
  policies[p.name] = existing.id;
}

// ---------------------------------------------------------------- hash banks (Coop creates them in HMA)
const wantedBanks = {
  knownBad: { name: 'Photos known-bad', description: 'Confirmed prohibited images: block on upload' },
  needsReview: { name: 'Photos needs-review', description: 'Graylist: hold for human review' },
};
const banks = {};
for (const [key, b] of Object.entries(wantedBanks)) {
  let existing = hashBanks.find((x) => x.name === b.name);
  if (!existing) {
    const r = await gql.request(
      `mutation($i: CreateHashBankInput!) { createHashBank(input: $i) {
        __typename ... on MutateHashBankSuccessResponse { data { id name hma_name } warning } } }`,
      { i: { ...b, enabled_ratio: 1.0 } },
    );
    existing = unwrap(r.createHashBank, 'createHashBank');
    log('created bank', existing.name, '->', existing.hma_name);
  }
  banks[key] = { id: existing.id, name: existing.name, hmaName: existing.hma_name };
}

// ---------------------------------------------------------------- actions (webhooks into the app)
// `callbackUrlBody.effect` is merged into the webhook's `custom` object, so the app can dispatch
// on a stable string instead of on Coop's opaque action ids.
const wantedActions = {
  remove: { name: 'Remove photo', description: 'Take the photo down and notify the uploader', applyUserStrikes: true },
  removeAndBan: { name: 'Remove photo and ban image', description: 'Take down + add image to the known-bad bank so re-uploads are blocked', applyUserStrikes: true },
  hold: { name: 'Hold photo for review', description: 'Quarantine: visible only to the uploader until a moderator decides' },
  approve: { name: 'Approve photo', description: 'Publish / restore the photo' },
  suspendUploader: { name: 'Suspend uploader', description: 'Suspend the uploading account', itemTypeIds: [photoType.id, userType.id] },
};
const actions = {};
for (const [effect, a] of Object.entries(wantedActions)) {
  const input = {
    name: a.name,
    description: a.description,
    itemTypeIds: a.itemTypeIds ?? [photoType.id],
    callbackUrl: ACTION_WEBHOOK,
    callbackUrlBody: { effect },
    applyUserStrikes: a.applyUserStrikes ?? false,
  };
  const existing = myOrg.actions.find((x) => x.name === a.name);
  if (!existing) {
    const r = await gql.request(
      `mutation($i: CreateActionInput!) { createAction(input: $i) {
        __typename ... on MutateActionSuccessResponse { data { id name } } } }`,
      { i: input },
    );
    actions[effect] = unwrap(r.createAction, 'createAction').id;
    log('created action', a.name);
  } else {
    actions[effect] = existing.id;
    if (existing.callbackUrl !== ACTION_WEBHOOK) {
      await gql.request(
        `mutation($i: UpdateActionInput!) { updateAction(input: $i) { __typename } }`,
        { i: { id: existing.id, callbackUrl: ACTION_WEBHOOK, callbackUrlBody: { effect } } },
      );
      log('updated action callback', a.name);
    }
  }
}
const enqueueToMrt = myOrg.actions.find((x) => x.__typename === 'EnqueueToMrtAction');
if (!enqueueToMrt) throw new Error('built-in Enqueue Item to Manual Review action missing');
actions.enqueueToMrt = enqueueToMrt.id;
// Coop attaches its built-in actions (enqueue to MRT/NCMEC) to every new item type automatically.

// ---------------------------------------------------------------- review queues
const wantedQueues = [
  { key: 'review', name: 'Photo review', isAppealsQueue: false },
  { key: 'appeals', name: 'Photo appeals', isAppealsQueue: true },
];
const queues = {};
for (const q of wantedQueues) {
  let existing = myOrg.mrtQueues.find((x) => x.name === q.name);
  if (!existing) {
    const r = await gql.request(
      `mutation($i: CreateManualReviewQueueInput!) { createManualReviewQueue(input: $i) {
        __typename ... on MutateManualReviewQueueSuccessResponse { data { id name isDefaultQueue } } } }`,
      {
        i: {
          name: q.name,
          description: q.isAppealsQueue ? 'Uploader appeals' : 'Held photos and user reports',
          userIds: [me.id],
          roleIds: [],
          hiddenActionIds: [],
          isAppealsQueue: q.isAppealsQueue,
          autoCloseJobs: false,
        },
      },
    );
    existing = unwrap(r.createManualReviewQueue, 'createManualReviewQueue');
    log('created queue', q.name, existing.isDefaultQueue ? '(default)' : '');
  }
  queues[q.key] = existing.id;
}

// ---------------------------------------------------------------- rules
const imageField = { type: 'CONTENT_FIELD', name: 'image', contentTypeId: photoType.id };
const captionField = { type: 'CONTENT_FIELD', name: 'caption', contentTypeId: photoType.id };
const sig = (type) => ({ id: JSON.stringify({ type }), type });
// Terms that send a caption to review. Real apps would use a text bank or a text classifier.
const CAPTION_REVIEW_TERMS = ['dm for prices', 'free crypto', 'cash app me'];
const wantedRules = [
  {
    name: 'Known-bad image match',
    description: 'Image matches the known-bad hash bank: remove (the app already blocks this pre-publish)',
    condition: { input: imageField, signal: sig('IMAGE_SIMILARITY_MATCH'), matchingValues: { imageBankIds: [String(banks.knownBad.id)] } },
    actionIds: [actions.remove],
    policyIds: [policies['Prohibited imagery']],
  },
  {
    name: 'Needs-review image match',
    description: 'Image matches the graylist bank: hold and send to review',
    condition: { input: imageField, signal: sig('IMAGE_SIMILARITY_MATCH'), matchingValues: { imageBankIds: [String(banks.needsReview.id)] } },
    actionIds: [actions.hold, actions.enqueueToMrt],
    policyIds: [policies['Sensitive imagery']],
  },
  {
    name: 'Caption review terms',
    description: 'Caption contains solicitation terms: hold and send to review',
    condition: { input: captionField, signal: sig('TEXT_MATCHING_CONTAINS_TEXT'), matchingValues: { strings: CAPTION_REVIEW_TERMS } },
    actionIds: [actions.hold, actions.enqueueToMrt],
    policyIds: [policies['Spam and scams']],
  },
];
const rules = {};
for (const r of wantedRules) {
  const existing = myOrg.rules.find((x) => x.name === r.name);
  if (existing) {
    rules[r.name] = existing.id;
    continue;
  }
  const res = await gql.request(
    `mutation($i: CreateContentRuleInput!) { createContentRule(input: $i) {
      __typename ... on MutateContentRuleSuccessResponse { data { id name } } } }`,
    {
      i: {
        name: r.name,
        description: r.description,
        status: 'LIVE',
        contentTypeIds: [photoType.id],
        conditionSet: { conjunction: 'OR', conditions: [r.condition] },
        actionIds: r.actionIds,
        policyIds: r.policyIds,
        tags: ['photos-example'],
      },
    },
  );
  rules[r.name] = unwrap(res.createContentRule, `createContentRule ${r.name}`).id;
  log('created rule', r.name);
}

// ---------------------------------------------------------------- appeals + ignore callback
if (!myOrg.hasAppealsEnabled) {
  await gql.request(`mutation { updateHasAppealsEnabled(enabled: true) }`);
  log('enabled appeals');
}
await gql.request(
  `mutation($i: AppealSettingsInput!) { updateAppealSettings(input: $i) { __typename } }`,
  { i: { appealsCallbackUrl: `${E.appUrl}/webhooks/coop/appeal` } },
);
// "Ignore" in the review console calls this org-wide URL (not an action webhook).
if (myOrg.ignoreCallbackUrl !== `${E.appUrl}/webhooks/coop/ignore`) {
  await gql.request(`mutation($u: String) { updateIgnoreCallbackUrl(url: $u) }`, { u: `${E.appUrl}/webhooks/coop/ignore` });
  log('set ignore callback url');
}

// ---------------------------------------------------------------- user strikes
// Actions with applyUserStrikes add a strike to the content's creator; at 3 strikes Coop fires
// "Suspend uploader" against the *user* item (webhook item.typeId = user type).
const STRIKES_TO_SUSPEND = 3;
await gql.request(
  `mutation($i: SetAllUserStrikeThresholdsInput!) { setAllUserStrikeThresholds(input: $i) { __typename } }`,
  { i: { thresholds: [{ threshold: STRIKES_TO_SUSPEND, actions: [actions.suspendUploader] }] } },
);

// ---------------------------------------------------------------- HMA bank seeding
// [gap:coop] Coop can create banks but cannot add content to them, so this goes straight to HMA.
const seeds = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'seed-images.json'), 'utf8'));
const seeded = prev.seeded ?? {};
const toSeed = { knownBad: seeds['known-bad-1'], needsReview: seeds['needs-review-1'] };
for (const [bankKey, seed] of Object.entries(toSeed)) {
  const key = `${banks[bankKey].hmaName}:${seed}`;
  if (seeded[key]) continue;
  const png = toPng(renderPattern(seed));
  const r = await hma.addImageToBank(E.hmaUrl, banks[bankKey].hmaName, png, {
    content_id: `seed:${seed}`,
  });
  seeded[key] = r.id ?? true;
  log(`seeded ${bankKey} with ${seed}`);
}

const config = {
  orgId: myOrg.id,
  adminUserId: me.id,
  itemTypes: { photo: photoType.id, user: userType.id },
  policies,
  banks,
  actions,
  queues,
  rules,
  publicSigningKey: myOrg.publicSigningKey,
  seeded,
  captionReviewTerms: CAPTION_REVIEW_TERMS,
  strikesToSuspend: STRIKES_TO_SUSPEND,
};
fs.writeFileSync(COOP_CONFIG_PATH, JSON.stringify(config, null, 2));
log('wrote', COOP_CONFIG_PATH);

// HMA only matches content after its periodic index rebuild (up to ~3 min). Wait for it so a test
// run right after setup sees the seeded banks.
const deadline = Date.now() + 6 * 60_000;
for (const [bankKey, seed] of Object.entries(toSeed)) {
  const png = toPng(renderPattern(seed));
  for (;;) {
    const m = await hma.lookupImage(E.hmaUrl, png, [banks[bankKey].hmaName]);
    if (m.matchedBanks.length) break;
    if (Date.now() > deadline) throw new Error(`HMA index never picked up ${bankKey}`);
    log(`waiting for HMA index to include ${bankKey} seed...`);
    await new Promise((r) => setTimeout(r, 10_000));
  }
}
log('done; HMA index includes seeded images');
