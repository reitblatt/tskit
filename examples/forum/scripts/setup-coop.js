// One-time (idempotent) provisioning of the forum's Coop org.
//
//   pnpm setup:coop
//
// Requires COOP_ADMIN_EMAIL / COOP_ADMIN_PASSWORD / COOP_API_KEY in .env (from
// `create-org-and-user.js`). Creates or updates, by name:
//   - item types: the default User type (fields updated), Post, Comment
//   - policies (report reasons)
//   - custom actions whose webhooks point back at this app
//   - a default review queue and an appeals queue
//   - appeals enabled + appeal callback URL, ignore ("no action") callback URL
// and writes the resulting IDs plus the webhook verification public key to
// .data/coop.json, which the app reads at startup.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CoopAdmin } from './coop-admin.js';
import { forumCoopConfig } from '../src/coop/config-spec.js';

const here = dirname(fileURLToPath(import.meta.url));
const COOP_URL = process.env.COOP_URL ?? 'http://localhost:8080';
const APP_URL = (process.env.APP_URL ?? 'http://localhost:4100').replace(/\/$/, '');

for (const k of ['COOP_ADMIN_EMAIL', 'COOP_ADMIN_PASSWORD', 'COOP_API_KEY']) {
  if (!process.env[k]) throw new Error(`Missing ${k} in environment (.env)`);
}

const admin = new CoopAdmin({
  baseUrl: COOP_URL,
  email: process.env.COOP_ADMIN_EMAIL,
  password: process.env.COOP_ADMIN_PASSWORD,
});

const ORG_QUERY = /* GraphQL */ `
  query ForumSetupOrg {
    myOrg {
      id
      name
      publicSigningKey
      hasAppealsEnabled
      ignoreCallbackUrl
      itemTypes {
        __typename
        ... on ItemTypeBase { id name }
        ... on UserItemType { isDefaultUserType }
      }
      actions {
        __typename
        ... on ActionBase { id name }
        ... on CustomAction { callbackUrl }
      }
      policies { id name }
      rules { __typename id name }
      mrtQueues { id name isDefaultQueue isAppealsQueue }
    }
    appealSettings { appealsCallbackUrl }
  }
`;

function fieldErrors(res, what) {
  if (res.__typename && !res.__typename.endsWith('SuccessResponse')) {
    throw new Error(`${what} failed: ${JSON.stringify(res)}`);
  }
}

async function main() {
  await admin.login();
  let { myOrg: org } = await admin.gql(ORG_QUERY);
  console.log(`Coop org: ${org.name} (${org.id})`);

  const spec = forumCoopConfig;
  const out = { orgId: org.id, coopUrl: COOP_URL, appUrl: APP_URL, itemTypes: {}, policies: {}, actions: {}, queues: {} };

  // --- Item types -------------------------------------------------------
  const userType = org.itemTypes.find((t) => t.__typename === 'UserItemType' && t.isDefaultUserType);
  {
    const res = (
      await admin.gql(
        `mutation($input: UpdateUserItemTypeInput!) { updateUserItemType(input: $input) {
          __typename ... on MutateUserTypeSuccessResponse { data { id name } } ... on Error { title detail } } }`,
        { input: { id: userType.id, name: spec.itemTypes.user.name, description: spec.itemTypes.user.description, fields: spec.itemTypes.user.fields, fieldRoles: spec.itemTypes.user.fieldRoles } },
      )
    ).updateUserItemType;
    fieldErrors(res, 'updateUserItemType');
    out.itemTypes.user = userType.id;
    console.log(`  item type User -> ${userType.id} (updated default user type)`);
  }
  for (const key of ['post', 'comment']) {
    const t = spec.itemTypes[key];
    const existing = org.itemTypes.find((it) => it.name === t.name);
    const input = { name: t.name, description: t.description, fields: t.fields, fieldRoles: t.fieldRoles };
    let res;
    if (existing) {
      res = (
        await admin.gql(
          `mutation($input: UpdateContentItemTypeInput!) { updateContentItemType(input: $input) {
            __typename ... on MutateContentTypeSuccessResponse { data { id } } ... on Error { title detail } } }`,
          { input: { id: existing.id, ...input } },
        )
      ).updateContentItemType;
    } else {
      res = (
        await admin.gql(
          `mutation($input: CreateContentItemTypeInput!) { createContentItemType(input: $input) {
            __typename ... on MutateContentTypeSuccessResponse { data { id } } ... on Error { title detail } } }`,
          { input },
        )
      ).createContentItemType;
    }
    fieldErrors(res, `${existing ? 'update' : 'create'}ContentItemType ${t.name}`);
    out.itemTypes[key] = res.data.id;
    console.log(`  item type ${t.name} -> ${res.data.id} (${existing ? 'updated' : 'created'})`);
  }

  // --- Policies ---------------------------------------------------------
  // addPolicies creates a batch in parallel and, in my runs, intermittently
  // failed one of them with no detail; create them one by one instead.
  for (const { key, ...p } of spec.policies) {
    if (org.policies.some((x) => x.name === p.name)) continue;
    const res = (
      await admin.gql(
        `mutation($p: [AddPolicyInput!]!) { addPolicies(policies: $p) { policies { id name } failures failureDetails { title detail } } }`,
        { p: [p] },
      )
    ).addPolicies;
    if (res.failures.length) throw new Error(`addPolicies ${p.name} failed: ${JSON.stringify(res.failureDetails)}`);
  }
  ({ myOrg: org } = await admin.gql(ORG_QUERY));
  for (const p of spec.policies) {
    out.policies[p.key] = { id: org.policies.find((x) => x.name === p.name).id, name: p.name };
  }
  console.log(`  policies: ${spec.policies.map((p) => p.name).join(', ')}`);

  // --- Actions (webhooks back into this app) ----------------------------
  for (const a of spec.actions) {
    const existing = org.actions.find((x) => x.name === a.name);
    const input = {
      name: a.name,
      description: a.description,
      itemTypeIds: a.itemTypes.map((k) => out.itemTypes[k]),
      callbackUrl: `${APP_URL}/webhooks/coop/action/${a.effect}`,
      applyUserStrikes: a.applyUserStrikes ?? false,
    };
    let res;
    if (existing) {
      res = (
        await admin.gql(
          `mutation($input: UpdateActionInput!) { updateAction(input: $input) {
            __typename ... on MutateActionSuccessResponse { data { id } } ... on Error { title detail } } }`,
          { input: { id: existing.id, ...input } },
        )
      ).updateAction;
    } else {
      res = (
        await admin.gql(
          `mutation($input: CreateActionInput!) { createAction(input: $input) {
            __typename ... on MutateActionSuccessResponse { data { id } } ... on Error { title detail } } }`,
          { input },
        )
      ).createAction;
    }
    fieldErrors(res, `action ${a.name}`);
    out.actions[a.effect] = { id: res.data.id, name: a.name };
    console.log(`  action ${a.name} -> ${res.data.id} -> ${input.callbackUrl}`);
  }

  // --- Proactive rules (run on POST /items/async submissions) -----------
  for (const r of spec.rules) {
    // One leaf condition per item type: a CONTENT_FIELD input names a field of a
    // specific item type.
    const conditionSet = {
      conjunction: 'OR',
      conditions: r.itemTypes.map((k) => ({
        input: { type: 'CONTENT_FIELD', name: r.field, contentTypeId: out.itemTypes[k] },
        signal: { id: JSON.stringify({ type: 'TEXT_MATCHING_CONTAINS_TEXT' }), type: 'TEXT_MATCHING_CONTAINS_TEXT' },
        matchingValues: { strings: r.keywords },
      })),
    };
    const input = {
      name: r.name,
      description: r.description,
      status: 'LIVE',
      contentTypeIds: r.itemTypes.map((k) => out.itemTypes[k]),
      conditionSet,
      actionIds: [out.actions[r.action].id],
      policyIds: [out.policies[r.policy].id],
      tags: ['forum-example'],
    };
    const existing = org.rules.find((x) => x.name === r.name);
    const res = existing
      ? (
          await admin.gql(
            `mutation($input: UpdateContentRuleInput!) { updateContentRule(input: $input) { __typename ... on MutateContentRuleSuccessResponse { data { id } } ... on Error { title detail } } }`,
            { input: { id: existing.id, ...input } },
          )
        ).updateContentRule
      : (
          await admin.gql(
            `mutation($input: CreateContentRuleInput!) { createContentRule(input: $input) { __typename ... on MutateContentRuleSuccessResponse { data { id } } ... on Error { title detail } } }`,
            { input },
          )
        ).createContentRule;
    fieldErrors(res, `rule ${r.name}`);
    console.log(`  rule "${r.name}" -> ${res.data.id} (${existing ? 'updated' : 'created'})`);
  }

  // --- Queues -----------------------------------------------------------
  // The first non-appeals queue an org creates becomes its default queue;
  // reports with no matching routing rule land there. Same for appeals.
  for (const q of spec.queues) {
    let existing = org.mrtQueues.find((x) => x.name === q.name);
    if (!existing) {
      const res = (
        await admin.gql(
          `mutation($input: CreateManualReviewQueueInput!) { createManualReviewQueue(input: $input) {
            __typename ... on MutateManualReviewQueueSuccessResponse { data { id isDefaultQueue } } ... on Error { title } } }`,
          {
            input: {
              name: q.name,
              description: q.description,
              userIds: [admin.user.id],
              roleIds: [],
              hiddenActionIds: [],
              isAppealsQueue: q.isAppealsQueue,
              autoCloseJobs: false,
            },
          },
        )
      ).createManualReviewQueue;
      fieldErrors(res, `queue ${q.name}`);
      existing = { id: res.data.id, isDefaultQueue: res.data.isDefaultQueue };
    }
    out.queues[q.key] = { id: existing.id, name: q.name, isDefaultQueue: existing.isDefaultQueue };
    console.log(`  queue ${q.name} -> ${existing.id}${existing.isDefaultQueue ? ' (default)' : ''}`);
  }

  // --- Appeals + "no action" callbacks ----------------------------------
  await admin.gql(`mutation { updateHasAppealsEnabled(enabled: true) }`);
  await admin.gql(
    `mutation($input: AppealSettingsInput!) { updateAppealSettings(input: $input) { appealsCallbackUrl } }`,
    { input: { appealsCallbackUrl: `${APP_URL}/webhooks/coop/appeal`, appealsCallbackHeaders: {}, appealsCallbackBody: {} } },
  );
  await admin.gql(`mutation($url: String) { updateIgnoreCallbackUrl(url: $url) }`, {
    url: `${APP_URL}/webhooks/coop/ignore`,
  });
  console.log(`  appeals enabled -> ${APP_URL}/webhooks/coop/appeal`);
  console.log(`  ignore callback -> ${APP_URL}/webhooks/coop/ignore`);

  ({ myOrg: org } = await admin.gql(ORG_QUERY));
  out.publicSigningKey = org.publicSigningKey;
  out.generatedAt = new Date().toISOString();

  const outPath = join(here, '..', '.data', 'coop.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`Wrote ${outPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
