// Config → Coop GraphQL inputs, and the diff between what the config wants and what the
// org has. Pure: `tskit sync` fetches the org, plans, applies one stage, refetches.
import {
  entityFields,
  entityTypeName,
  type ParsedField,
  type RuleConfig,
  type TrustSafetyConfig,
  type TrustSafetyState,
  userEntityKey,
} from '@tskit/core';

export interface RemoteItemType {
  __typename: string;
  id: string;
  name: string;
  description?: string | null;
  baseFields?: { name: string; type: string; required: boolean }[];
  isDefaultUserType?: boolean;
  schemaFieldRoles?: Record<string, string | null>;
}

export interface RemoteLeafCondition {
  __typename?: string;
  input?: { type: string; name?: string | null; contentTypeId?: string | null };
  signal?: { id?: string; type: string } | null;
  matchingValues?: { strings?: string[] | null; imageBankIds?: string[] | null } | null;
}

export interface RemoteOrg {
  me: { id: string };
  org: {
    id: string;
    name: string;
    publicSigningKey: string;
    hasAppealsEnabled: boolean;
    ignoreCallbackUrl: string | null;
    userStrikeThresholds: { threshold: number; actions: string[] }[];
    itemTypes: RemoteItemType[];
    actions: {
      __typename: string;
      id: string;
      name: string;
      description?: string | null;
      applyUserStrikes?: boolean | null;
      itemTypes?: { id: string }[];
      callbackUrl?: string;
      callbackUrlBody?: unknown;
    }[];
    policies: { id: string; name: string; policyText?: string | null; policyType?: string | null }[];
    rules: {
      __typename: string;
      id: string;
      name: string;
      description?: string | null;
      status: string;
      policies: { id: string }[];
      actions: { id: string }[];
      itemTypes?: { id: string }[];
      conditionSet: { conjunction: string; conditions: RemoteLeafCondition[] };
    }[];
    mrtQueues: { id: string; name: string; isDefaultQueue: boolean; isAppealsQueue: boolean }[];
  };
  hashBanks: { id: string; name: string; hma_name: string }[];
  appealSettings: { appealsCallbackUrl?: string | null; appealsCallbackBody?: unknown } | null;
}

export const REMOTE_QUERY = /* GraphQL */ `
  query TskitSyncOrg {
    me { id }
    myOrg {
      id name publicSigningKey hasAppealsEnabled ignoreCallbackUrl
      userStrikeThresholds { threshold actions }
      itemTypes {
        __typename
        ... on ItemTypeBase { id name description baseFields { name type required } }
        ... on UserItemType { isDefaultUserType schemaFieldRoles { displayName createdAt profileIcon backgroundImage isDeleted ipAddress email } }
        ... on ContentItemType { schemaFieldRoles { displayName parentId threadId createdAt creatorId isDeleted ipAddress } }
      }
      actions {
        __typename
        ... on ActionBase { id name description applyUserStrikes itemTypes { ... on ItemTypeBase { id } } }
        ... on CustomAction { callbackUrl callbackUrlBody }
      }
      policies { id name policyText policyType }
      rules {
        __typename id name description status
        policies { id }
        actions { ... on ActionBase { id } }
        ... on ContentRule { itemTypes { ... on ItemTypeBase { id } } }
        conditionSet { conjunction conditions { __typename ... on LeafCondition { input { type name contentTypeId } signal { id type } matchingValues { strings imageBankIds } } } }
      }
      mrtQueues { id name isDefaultQueue isAppealsQueue }
    }
    hashBanks { id name hma_name }
    appealSettings { appealsCallbackUrl appealsCallbackBody }
  }
`;

export type ChangeKind = 'itemType' | 'policy' | 'bank' | 'action' | 'rule' | 'queue' | 'appeals' | 'ignoreCallback' | 'strikes';

export interface Change {
  kind: ChangeKind;
  op: 'create' | 'update';
  /** Config key (or rule/queue name). */
  key: string;
  name: string;
  /** Human-readable diff lines. */
  diff: string[];
  /** Changes run in stage order; a stage runs only once everything before it exists in Coop. */
  stage: number;
  mutation: string;
  variables: Record<string, unknown>;
  /** Result field holding the mutation's union, checked for a Success type. */
  resultField: string;
}

export interface Plan {
  changes: Change[];
  warnings: string[];
}

const FIELD_TYPES: Record<string, string> = {
  string: 'STRING',
  number: 'NUMBER',
  boolean: 'BOOLEAN',
  datetime: 'DATETIME',
  url: 'URL',
  image: 'IMAGE',
  video: 'VIDEO',
  audio: 'AUDIO',
  id: 'ID',
  email: 'EMAIL_ADDRESS',
  ip: 'IP_ADDRESS',
  ref: 'RELATED_ITEM',
};

/** Placeholder for the id of something this sync is about to create. */
export const pending = (kind: string, key: string) => `<new ${kind} ${key}>`;
export const isPending = (v: unknown): boolean => typeof v === 'string' && v.startsWith('<new ');

export function fieldInputs(fields: ParsedField[]) {
  return fields.map((f) => ({ name: f.name, type: FIELD_TYPES[f.type], required: f.required }));
}

export function itemTypeInput(key: string, config: TrustSafetyConfig) {
  const entity = config.entities[key]!;
  return {
    name: entityTypeName(key, entity),
    ...(entity.description ? { description: entity.description } : {}),
    fields: fieldInputs(entityFields(entity)),
    fieldRoles: { ...entity.roles },
  };
}

export function policyInput(key: string, config: TrustSafetyConfig) {
  const p = config.policies[key]!;
  return { name: p.name, ...(p.text ? { policyText: p.text } : {}), ...(p.type ? { policyType: p.type } : {}) };
}

export function actionInput(effect: string, config: TrustSafetyConfig, ids: { itemTypes: Record<string, string> }) {
  const a = config.actions[effect]!;
  return {
    name: a.name,
    ...(a.description ? { description: a.description } : {}),
    itemTypeIds: a.on.map((e) => ids.itemTypes[e] ?? pending('itemType', e)),
    callbackUrl: config.webhookUrl,
    // Coop merges this into the webhook's `custom`: dispatch on a stable name, not an opaque id.
    callbackUrlBody: { tskit: { effect } },
    applyUserStrikes: Boolean(a.strikes),
  };
}

const signal = (type: string) => ({ id: JSON.stringify({ type }), type });

export function ruleConditionSet(rule: RuleConfig, ids: { itemTypes: Record<string, string>; banks: Record<string, string> }) {
  return {
    conjunction: 'OR',
    // One leaf per field: a CONTENT_FIELD input names a field of one item type.
    conditions: [rule.when.field].flat().map((path) => {
      const [entity, field] = path.split('.') as [string, string];
      const input = { type: 'CONTENT_FIELD', name: field, contentTypeId: ids.itemTypes[entity] ?? pending('itemType', entity) };
      if (rule.when.matchesBank) {
        const bank = ids.banks[rule.when.matchesBank] ?? pending('bank', rule.when.matchesBank);
        return { input, signal: signal('IMAGE_SIMILARITY_MATCH'), matchingValues: { imageBankIds: [bank] } };
      }
      return { input, signal: signal('TEXT_MATCHING_CONTAINS_TEXT'), matchingValues: { strings: rule.when.containsAny } };
    }),
  };
}

export function ruleInput(
  rule: RuleConfig,
  config: TrustSafetyConfig,
  ids: { itemTypes: Record<string, string>; banks: Record<string, string>; actions: Record<string, string>; policies: Record<string, string>; enqueueToMrt?: string },
) {
  const entities = [...new Set([rule.when.field].flat().map((f) => f.split('.')[0]!))];
  const review = rule.do.some((e) => config.actions[e]?.review);
  if (review && !ids.enqueueToMrt) throw new Error(`rule '${rule.name}': the org has no built-in "Enqueue to Manual Review" action`);
  return {
    name: rule.name,
    ...(rule.description ? { description: rule.description } : {}),
    status: rule.status ?? 'LIVE',
    contentTypeIds: entities.map((e) => ids.itemTypes[e] ?? pending('itemType', e)),
    conditionSet: ruleConditionSet(rule, ids),
    actionIds: [...rule.do.map((e) => ids.actions[e] ?? pending('action', e)), ...(review ? [ids.enqueueToMrt!] : [])],
    policyIds: [ids.policies[rule.policy] ?? pending('policy', rule.policy)],
    tags: ['tskit'],
  };
}

// ---------------------------------------------------------------- diffing

const sorted = (xs: readonly unknown[] = []) => [...xs].map((x) => JSON.stringify(x)).sort();
const sameSet = (a: readonly unknown[] = [], b: readonly unknown[] = []) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

function compare(diff: string[], label: string, want: unknown, have: unknown, equal = JSON.stringify(want) === JSON.stringify(have)) {
  if (!equal) diff.push(`${label}: ${show(have ?? null)} → ${show(want)}`);
}

const canonicalConditions = (conditions: RemoteLeafCondition[]) =>
  conditions.map((c) => ({
    input: { type: c.input?.type, name: c.input?.name ?? null, contentTypeId: c.input?.contentTypeId ?? null },
    signal: c.signal?.type ?? null,
    strings: [...(c.matchingValues?.strings ?? [])].sort(),
    imageBankIds: [...(c.matchingValues?.imageBankIds ?? [])].map(String).sort(),
  }));

/** Ids of everything the config names, as far as it already exists in the org (matched by name). */
export function resolveIds(config: TrustSafetyConfig, remote: RemoteOrg) {
  const userKey = userEntityKey(config);
  const byName = <T extends { name: string }>(xs: T[], name: string) => xs.find((x) => x.name === name);
  const itemTypes: Record<string, string> = {};
  for (const [key, entity] of Object.entries(config.entities)) {
    const t =
      key === userKey
        ? remote.org.itemTypes.find((x) => x.__typename === 'UserItemType' && x.isDefaultUserType)
        : remote.org.itemTypes.find((x) => x.__typename !== 'UserItemType' && x.name === entityTypeName(key, entity));
    if (t) itemTypes[key] = t.id;
  }
  const pick = <T extends { id: string; name: string }>(xs: T[], wanted: Record<string, { name: string }>) =>
    Object.fromEntries(
      Object.entries(wanted)
        .map(([k, v]) => [k, byName(xs, v.name)?.id] as const)
        .filter(([, id]) => id),
    ) as Record<string, string>;
  const customActions = remote.org.actions.filter((a) => a.__typename === 'CustomAction');
  return {
    itemTypes,
    policies: pick(remote.org.policies, config.policies),
    actions: pick(customActions, config.actions),
    banks: pick(remote.hashBanks, config.banks ?? {}),
    rules: Object.fromEntries((config.rules ?? []).map((r) => [r.name, byName(remote.org.rules, r.name)?.id]).filter(([, id]) => id)) as Record<string, string>,
    queues: pick(remote.org.mrtQueues, config.queues ?? {}),
    enqueueToMrt: remote.org.actions.find((a) => a.__typename === 'EnqueueToMrtAction')?.id,
  };
}

const MUTATIONS = {
  updateUserItemType: `mutation($input: UpdateUserItemTypeInput!) { updateUserItemType(input: $input) { __typename ... on MutateUserTypeSuccessResponse { data { id } } ... on Error { title detail } } }`,
  createContentItemType: `mutation($input: CreateContentItemTypeInput!) { createContentItemType(input: $input) { __typename ... on MutateContentTypeSuccessResponse { data { id } } ... on Error { title detail } } }`,
  updateContentItemType: `mutation($input: UpdateContentItemTypeInput!) { updateContentItemType(input: $input) { __typename ... on MutateContentTypeSuccessResponse { data { id } } ... on Error { title detail } } }`,
  addPolicies: `mutation($input: [AddPolicyInput!]!) { addPolicies(policies: $input) { policies { id } failures failureDetails { title detail } } }`,
  updatePolicy: `mutation($input: UpdatePolicyInput!) { updatePolicy(input: $input) { __typename } }`,
  createHashBank: `mutation($input: CreateHashBankInput!) { createHashBank(input: $input) { __typename ... on MutateHashBankSuccessResponse { data { id } warning } ... on Error { title detail } } }`,
  createAction: `mutation($input: CreateActionInput!) { createAction(input: $input) { __typename ... on MutateActionSuccessResponse { data { id } } ... on Error { title detail } } }`,
  updateAction: `mutation($input: UpdateActionInput!) { updateAction(input: $input) { __typename ... on MutateActionSuccessResponse { data { id } } ... on Error { title detail } } }`,
  createContentRule: `mutation($input: CreateContentRuleInput!) { createContentRule(input: $input) { __typename ... on MutateContentRuleSuccessResponse { data { id } } ... on Error { title detail } } }`,
  updateContentRule: `mutation($input: UpdateContentRuleInput!) { updateContentRule(input: $input) { __typename ... on MutateContentRuleSuccessResponse { data { id } } ... on Error { title detail } } }`,
  createManualReviewQueue: `mutation($input: CreateManualReviewQueueInput!) { createManualReviewQueue(input: $input) { __typename ... on MutateManualReviewQueueSuccessResponse { data { id isDefaultQueue } } ... on Error { title detail } } }`,
  updateHasAppealsEnabled: `mutation($enabled: Boolean!) { updateHasAppealsEnabled(enabled: $enabled) }`,
  updateAppealSettings: `mutation($input: AppealSettingsInput!) { updateAppealSettings(input: $input) { appealsCallbackUrl } }`,
  updateIgnoreCallbackUrl: `mutation($url: String) { updateIgnoreCallbackUrl(url: $url) }`,
  setAllUserStrikeThresholds: `mutation($input: SetAllUserStrikeThresholdsInput!) { setAllUserStrikeThresholds(input: $input) { __typename } }`,
};

export function planSync(config: TrustSafetyConfig, remote: RemoteOrg): Plan {
  const changes: Change[] = [];
  const warnings: string[] = [];
  const ids = resolveIds(config, remote);
  const userKey = userEntityKey(config);
  const add = (c: Omit<Change, 'resultField'> & { resultField?: string }) =>
    changes.push({ resultField: Object.keys(MUTATIONS).find((m) => c.mutation === MUTATIONS[m as keyof typeof MUTATIONS])!, ...c });

  // Item types. The user entity adopts the org's default User type: strikes and author lookups key on it.
  for (const key of Object.keys(config.entities)) {
    const want = itemTypeInput(key, config);
    const have = remote.org.itemTypes.find((t) => t.id === ids.itemTypes[key]);
    if (!have) {
      if (key === userKey) throw new Error('the org has no default User item type');
      add({ kind: 'itemType', op: 'create', key, name: want.name, diff: [], stage: 1, mutation: MUTATIONS.createContentItemType, variables: { input: want } });
      continue;
    }
    const diff: string[] = [];
    compare(diff, 'name', want.name, have.name);
    if (want.description) compare(diff, 'description', want.description, have.description);
    compare(diff, 'fields', sorted(want.fields), sorted(have.baseFields?.map(({ name, type, required }) => ({ name, type, required }))));
    const haveRoles = Object.fromEntries(Object.entries(have.schemaFieldRoles ?? {}).filter(([, v]) => v));
    compare(diff, 'roles', want.fieldRoles, haveRoles, JSON.stringify(Object.entries(want.fieldRoles).sort()) === JSON.stringify(Object.entries(haveRoles).sort()));
    if (diff.length) {
      add({
        kind: 'itemType',
        op: 'update',
        key,
        name: want.name,
        diff,
        stage: 1,
        mutation: key === userKey ? MUTATIONS.updateUserItemType : MUTATIONS.updateContentItemType,
        variables: { input: { id: have.id, ...want } },
      });
    }
  }

  // Policies one at a time: a batched addPolicies intermittently failed one with no detail (forum C9).
  for (const key of Object.keys(config.policies)) {
    const want = policyInput(key, config);
    const have = remote.org.policies.find((p) => p.id === ids.policies[key]);
    if (!have) {
      add({ kind: 'policy', op: 'create', key, name: want.name, diff: [], stage: 1, mutation: MUTATIONS.addPolicies, variables: { input: [want] } });
      continue;
    }
    const diff: string[] = [];
    if (want.policyText) compare(diff, 'text', want.policyText, have.policyText);
    if (want.policyType) compare(diff, 'type', want.policyType, have.policyType);
    if (diff.length) {
      add({
        kind: 'policy',
        op: 'update',
        key,
        name: want.name,
        diff,
        stage: 1,
        mutation: MUTATIONS.updatePolicy,
        variables: { input: { id: have.id, name: have.name, policyText: want.policyText ?? have.policyText, policyType: want.policyType ?? have.policyType } },
      });
    }
  }

  // Banks: Coop creates the HMA bank too; content goes in through HMA directly (R6).
  for (const [key, bank] of Object.entries(config.banks ?? {})) {
    if (ids.banks[key]) continue;
    add({
      kind: 'bank',
      op: 'create',
      key,
      name: bank.name,
      diff: [],
      stage: 1,
      mutation: MUTATIONS.createHashBank,
      variables: { input: { name: bank.name, ...(bank.description ? { description: bank.description } : {}), enabled_ratio: 1 } },
    });
  }

  for (const effect of Object.keys(config.actions)) {
    const want = actionInput(effect, config, ids);
    const have = remote.org.actions.find((a) => a.id === ids.actions[effect]);
    if (!have) {
      add({ kind: 'action', op: 'create', key: effect, name: want.name, diff: [], stage: 2, mutation: MUTATIONS.createAction, variables: { input: want } });
      continue;
    }
    const diff: string[] = [];
    if (want.description) compare(diff, 'description', want.description, have.description);
    compare(diff, 'item types', want.itemTypeIds, have.itemTypes?.map((t) => t.id), sameSet(want.itemTypeIds, have.itemTypes?.map((t) => t.id)));
    compare(diff, 'callbackUrl', want.callbackUrl, have.callbackUrl);
    compare(diff, 'callbackUrlBody', want.callbackUrlBody, have.callbackUrlBody);
    compare(diff, 'strikes', want.applyUserStrikes, Boolean(have.applyUserStrikes));
    if (diff.length) {
      add({ kind: 'action', op: 'update', key: effect, name: want.name, diff, stage: 2, mutation: MUTATIONS.updateAction, variables: { input: { id: have.id, ...want } } });
    }
  }

  for (const rule of config.rules ?? []) {
    const want = ruleInput(rule, config, { ...ids, banks: Object.fromEntries(Object.entries(ids.banks).map(([k, v]) => [k, v])) });
    const have = remote.org.rules.find((r) => r.id === ids.rules[rule.name]);
    if (!have) {
      add({ kind: 'rule', op: 'create', key: rule.name, name: rule.name, diff: [], stage: 3, mutation: MUTATIONS.createContentRule, variables: { input: want } });
      continue;
    }
    const diff: string[] = [];
    compare(diff, 'status', want.status, have.status);
    if (want.description) compare(diff, 'description', want.description, have.description);
    compare(diff, 'item types', want.contentTypeIds, have.itemTypes?.map((t) => t.id), sameSet(want.contentTypeIds, have.itemTypes?.map((t) => t.id)));
    compare(diff, 'actions', want.actionIds, have.actions.map((a) => a.id), sameSet(want.actionIds, have.actions.map((a) => a.id)));
    compare(diff, 'policies', want.policyIds, have.policies.map((p) => p.id), sameSet(want.policyIds, have.policies.map((p) => p.id)));
    const wantConditions = canonicalConditions(want.conditionSet.conditions as RemoteLeafCondition[]);
    const haveConditions = canonicalConditions(have.conditionSet.conditions);
    compare(diff, 'conditions', wantConditions, haveConditions, have.conditionSet.conjunction === 'OR' && sameSet(wantConditions, haveConditions));
    if (diff.length) {
      add({ kind: 'rule', op: 'update', key: rule.name, name: rule.name, diff, stage: 3, mutation: MUTATIONS.updateContentRule, variables: { input: { id: have.id, ...want } } });
    }
  }

  // Queues: Coop makes the first queue of each kind the default, with no way to change it (R8),
  // so the default one is created first.
  const queues = Object.entries(config.queues ?? {}).sort(([, a], [, b]) => Number(Boolean(b.default)) - Number(Boolean(a.default)));
  for (const [key, q] of queues) {
    const have = remote.org.mrtQueues.find((x) => x.id === ids.queues[key]);
    if (have) {
      if (have.isAppealsQueue !== Boolean(q.appeals)) warnings.push(`queue '${q.name}' exists with isAppealsQueue=${have.isAppealsQueue}; Coop can't change it`);
      if (q.default && !have.isDefaultQueue) warnings.push(`queue '${q.name}' is not the org's default ${q.appeals ? 'appeals ' : ''}queue in Coop; Coop has no API to change that`);
      continue;
    }
    const hasKind = remote.org.mrtQueues.some((x) => x.isAppealsQueue === Boolean(q.appeals));
    if (q.default && hasKind) warnings.push(`queue '${q.name}' will not become the default: the org already has a ${q.appeals ? 'appeals ' : ''}queue`);
    add({
      kind: 'queue',
      op: 'create',
      key,
      name: q.name,
      diff: [],
      stage: 3,
      mutation: MUTATIONS.createManualReviewQueue,
      variables: {
        input: {
          name: q.name,
          ...(q.description ? { description: q.description } : {}),
          userIds: [remote.me.id],
          roleIds: [],
          hiddenActionIds: [],
          isAppealsQueue: Boolean(q.appeals),
          autoCloseJobs: false,
        },
      },
    });
  }

  const appealsEnabled = config.appeals?.enabled ?? Object.values(config.queues ?? {}).some((q) => q.appeals);
  if (remote.org.hasAppealsEnabled !== appealsEnabled) {
    add({ kind: 'appeals', op: 'update', key: 'enabled', name: 'appeals', diff: [`enabled: ${remote.org.hasAppealsEnabled} → ${appealsEnabled}`], stage: 3, mutation: MUTATIONS.updateHasAppealsEnabled, variables: { enabled: appealsEnabled } });
  }
  if (appealsEnabled && remote.appealSettings?.appealsCallbackUrl !== config.webhookUrl) {
    add({
      kind: 'appeals',
      op: 'update',
      key: 'callback',
      name: 'appeal callback',
      diff: [`url: ${remote.appealSettings?.appealsCallbackUrl ?? null} → ${config.webhookUrl}`],
      stage: 3,
      mutation: MUTATIONS.updateAppealSettings,
      variables: { input: { appealsCallbackUrl: config.webhookUrl, appealsCallbackHeaders: {}, appealsCallbackBody: {} } },
    });
  }
  if (remote.org.ignoreCallbackUrl !== config.webhookUrl) {
    add({
      kind: 'ignoreCallback',
      op: 'update',
      key: 'ignore',
      name: 'ignore callback',
      diff: [`url: ${remote.org.ignoreCallbackUrl ?? null} → ${config.webhookUrl}`],
      stage: 3,
      mutation: MUTATIONS.updateIgnoreCallbackUrl,
      variables: { url: config.webhookUrl },
    });
  }

  if (config.strikes) {
    const want = config.strikes.map((s) => ({ threshold: s.threshold, actions: s.do.map((e) => ids.actions[e] ?? pending('action', e)) }));
    const have = remote.org.userStrikeThresholds.map((t) => ({ threshold: t.threshold, actions: [...t.actions].sort() }));
    const norm = want.map((t) => ({ ...t, actions: [...t.actions].sort() }));
    if (!sameSet(norm, have)) {
      add({
        kind: 'strikes',
        op: 'update',
        key: 'thresholds',
        name: 'strike thresholds',
        diff: [`${JSON.stringify(have)} → ${JSON.stringify(norm)}`],
        stage: 3,
        mutation: MUTATIONS.setAllUserStrikeThresholds,
        variables: { input: { thresholds: want } },
      });
    }
  }

  return { changes, warnings };
}

/** The state file for an org that matches the config. Throws if anything is still missing. */
export function stateFromRemote(config: TrustSafetyConfig, remote: RemoteOrg, coopUrl: string, previous?: TrustSafetyState): TrustSafetyState {
  const ids = resolveIds(config, remote);
  const missing = [
    ...Object.keys(config.entities).filter((k) => !ids.itemTypes[k]).map((k) => `item type ${k}`),
    ...Object.keys(config.policies).filter((k) => !ids.policies[k]).map((k) => `policy ${k}`),
    ...Object.keys(config.actions).filter((k) => !ids.actions[k]).map((k) => `action ${k}`),
    ...Object.keys(config.banks ?? {}).filter((k) => !ids.banks[k]).map((k) => `bank ${k}`),
    ...Object.keys(config.queues ?? {}).filter((k) => !ids.queues[k]).map((k) => `queue ${k}`),
    ...(config.rules ?? []).filter((r) => !ids.rules[r.name]).map((r) => `rule ${r.name}`),
  ];
  if (missing.length) throw new Error(`Coop is missing: ${missing.join(', ')} (run \`tskit sync --yes\`)`);
  return {
    coopUrl,
    orgId: remote.org.id,
    orgName: remote.org.name,
    webhookUrl: config.webhookUrl,
    publicSigningKey: remote.org.publicSigningKey,
    itemTypes: ids.itemTypes,
    policies: ids.policies,
    actions: ids.actions,
    builtinActions: { enqueueToMrt: ids.enqueueToMrt },
    banks: Object.fromEntries(
      Object.entries(ids.banks).map(([k, id]) => {
        const b = remote.hashBanks.find((x) => x.id === id)!;
        return [k, { id: String(id), name: b.name, hmaName: b.hma_name }];
      }),
    ),
    queues: ids.queues,
    rules: ids.rules,
    seeded: previous?.seeded ?? {},
    syncedAt: new Date().toISOString(),
  };
}

export function formatPlan(plan: Plan): string {
  const lines = plan.changes.map((c) => {
    const head = `${c.op === 'create' ? '+' : '~'} ${c.op} ${c.kind} ${c.name}`;
    return [head, ...c.diff.map((d) => `    ${d}`)].join('\n');
  });
  for (const w of plan.warnings) lines.push(`! ${w}`);
  return lines.length ? lines.join('\n') : 'Coop matches the config.';
}
