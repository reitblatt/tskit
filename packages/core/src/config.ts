export type ScalarFieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'datetime'
  | 'url'
  | 'image'
  | 'video'
  | 'audio'
  | 'id'
  | 'email'
  | 'ip';

/** `'string'`, `'string!'` (required), `'ref:user'`, or the object form. */
export type FieldSpec = string | { type: ScalarFieldType | `ref:${string}`; required?: boolean };

export type UserRole = 'displayName' | 'createdAt' | 'profileIcon' | 'backgroundImage' | 'isDeleted' | 'ipAddress' | 'email';
export type ContentRole = 'displayName' | 'createdAt' | 'creatorId' | 'threadId' | 'parentId' | 'isDeleted' | 'ipAddress';

export interface EntityConfig {
  kind: 'user' | 'content';
  /** Coop item type name. Defaults to the capitalized key. The `user` entity adopts the org's default User type. */
  name?: string;
  description?: string;
  /** Word used in user-facing messages ("your post"). Defaults to the key. */
  noun?: string;
  fields: Record<string, FieldSpec>;
  roles?: Partial<Record<UserRole | ContentRole, string>>;
  /**
   * A decision that arrives after the owner deleted the item (its `isDeleted` role is set):
   * `'record'` (default) applies, records and notifies as usual, so it can still count against
   * the author; `'ignore'` drops it.
   */
  whenDeleted?: 'record' | 'ignore';
  /**
   * Fields an effect writes that aren't news to a moderator (e.g. `['suspended']`): a change to
   * only these doesn't make a new version of the item for an Ignore (R3, design-storage.md §8).
   */
  unversioned?: string[];
}

export interface PolicyConfig {
  name: string;
  /** Coop PolicyType, e.g. SPAM, HARRASSMENT, HATE. */
  type?: string;
  text?: string;
  /** Label shown to end users when reporting. Defaults to `name`. */
  userText?: string;
}

export interface ActionConfig {
  /** Coop custom action name (what moderators click). */
  name: string;
  description?: string;
  /** Entity keys the action applies to. */
  on: string[];
  /** Adds a user strike to the content's creator. */
  strikes?: boolean;
  /**
   * `'creator'`: applied to a content item, the effect acts on the item's creator (e.g. a
   * "Suspend uploader" action offered on photo jobs). Default `'item'`.
   */
  target?: 'item' | 'creator';
  /** Effect run when an appeal against this action is accepted (or a dismiss lifts a review hold). */
  undo?: string;
  /** Effect run after this one (e.g. `ban` → bank → `remove`). */
  then?: string;
  /** Bank key: the item's image is added to this HMA bank before the effect runs. */
  bank?: string;
  /** Rules using this action also enqueue the item for manual review; a dismiss lifts it. */
  review?: boolean;
  /** Item state while this enforcement is active, e.g. 'removed', 'held', 'suspended'. */
  state?: string;
  /** Users may appeal it. Defaults to true when `undo` is set. */
  appealable?: boolean;
  /** Short label for the user's decision list, e.g. "Content removed". */
  label?: string;
  /**
   * Message to the affected user. Placeholders: {actor}, {target}, {policies}. `false` sends none.
   * Defaults to `messages.decision`.
   */
  message?: string | false;
}

export interface BankSeed {
  id: string;
  bytes: () => Uint8Array | Promise<Uint8Array>;
}

export interface BankConfig {
  name: string;
  description?: string;
  /** Images added to the HMA bank by `tskit sync` (once each, tracked in the state file). */
  seed?: BankSeed[];
}

export interface RuleCondition {
  /** `'post.body'` or several fields; each becomes one OR'ed leaf condition. */
  field: string | string[];
  containsAny?: string[];
  matchesBank?: string;
}

export interface RuleConfig {
  name: string;
  description?: string;
  when: RuleCondition;
  /** Effect (action) keys. */
  do: string[];
  policy: string;
  status?: 'LIVE' | 'BACKGROUND' | 'DRAFT';
}

export interface QueueConfig {
  name: string;
  description?: string;
  /** The org's default queue for reports (or for appeals when `appeals` is set). */
  default?: boolean;
  appeals?: boolean;
}

export interface StrikeConfig {
  threshold: number;
  do: string[];
}

export interface MediaGateConfig {
  block?: string[];
  hold?: string[];
  /** Verdict when HMA is unreachable. Default 'hold'. */
  onError?: 'allow' | 'hold' | 'block';
  /** Effect run when a moderator dismisses an item the gate held (e.g. 'approve'). */
  release?: string;
}

export interface Messages {
  /** Placeholders: {actor}, {target}, {policies}. */
  decision: string;
  appealHint: string;
  /** Placeholders: {reported}, {policies}. */
  reportActioned: string;
  reportDismissed: string;
  /** Placeholder: {target}. */
  appealAccepted: string;
  appealRejected: string;
  actorModerator: string;
  actorAutomated: string;
  noPolicy: string;
  /** Media gate notices to the owner. Placeholder: {target}. */
  gateBlock: string;
  gateHold: string;
  /** A moderator dismissed an item that was held for review. Placeholder: {target}. */
  released: string;
}

export interface TrustSafetyConfig {
  coop: {
    url: string;
    apiKey?: string;
    /** Review console URL, used by the test kit. */
    uiUrl?: string;
    /** Org admin login: Coop config is GraphQL-only behind a user session (R2). */
    admin?: { email?: string; password?: string };
  };
  hma?: { url: string };
  /** One URL for every Coop callback (actions, ignore, appeals). */
  webhookUrl: string;
  /** Prepended to every Coop item id, e.g. `dev-x7f2-`, so a reset dev DB never inherits old Coop history. */
  idPrefix?: string;
  /** Path of the per-environment state file written by `tskit sync`. Relative paths resolve against the config file. */
  stateFile?: string;
  entities: Record<string, EntityConfig>;
  policies: Record<string, PolicyConfig>;
  actions: Record<string, ActionConfig>;
  banks?: Record<string, BankConfig>;
  rules?: RuleConfig[];
  queues?: Record<string, QueueConfig>;
  strikes?: StrikeConfig[];
  appeals?: { enabled: boolean };
  media?: { gate?: MediaGateConfig };
  notifications?: {
    messages?: Partial<Messages>;
    links?: { appeal?: string; reports?: string };
  };
}

export function defineConfig<T extends TrustSafetyConfig>(config: T): T {
  validateConfig(config);
  return config;
}

export interface ParsedField {
  name: string;
  type: ScalarFieldType | 'ref';
  ref?: string;
  required: boolean;
}

export function parseField(name: string, spec: FieldSpec): ParsedField {
  const raw = typeof spec === 'string' ? spec : spec.type + (spec.required ? '!' : '');
  const required = raw.endsWith('!');
  const type = required ? raw.slice(0, -1) : raw;
  if (type.startsWith('ref:')) return { name, type: 'ref', ref: type.slice(4), required };
  return { name, type: type as ScalarFieldType, required };
}

export function entityFields(entity: EntityConfig): ParsedField[] {
  return Object.entries(entity.fields).map(([name, spec]) => parseField(name, spec));
}

export function entityTypeName(key: string, entity: EntityConfig): string {
  return entity.name ?? key.charAt(0).toUpperCase() + key.slice(1);
}

export function userEntityKey(config: TrustSafetyConfig): string {
  const keys = Object.entries(config.entities).filter(([, e]) => e.kind === 'user').map(([k]) => k);
  if (keys.length !== 1) throw new ConfigError(`exactly one entity must have kind 'user' (found ${keys.length})`);
  return keys[0]!;
}

export function isAppealable(action: ActionConfig): boolean {
  return action.appealable ?? Boolean(action.undo);
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function validateConfig(config: TrustSafetyConfig): void {
  const problems: string[] = [];
  const entityKeys = new Set(Object.keys(config.entities ?? {}));
  const actionKeys = new Set(Object.keys(config.actions ?? {}));
  const bankKeys = new Set(Object.keys(config.banks ?? {}));
  if (!config.coop?.url) problems.push('coop.url is required');
  if (!config.webhookUrl) problems.push('webhookUrl is required');
  try {
    userEntityKey(config);
  } catch (e) {
    problems.push((e as Error).message);
  }
  for (const [key, entity] of Object.entries(config.entities ?? {})) {
    const fields = new Map(entityFields(entity).map((f) => [f.name, f]));
    for (const f of fields.values()) {
      if (f.type === 'ref' && !entityKeys.has(f.ref!)) problems.push(`entities.${key}.fields.${f.name}: unknown entity '${f.ref}'`);
    }
    if (entity.whenDeleted === 'ignore' && !entity.roles?.isDeleted) problems.push(`entities.${key}.whenDeleted: needs an isDeleted role`);
    for (const field of entity.unversioned ?? []) if (!fields.has(field)) problems.push(`entities.${key}.unversioned: unknown field '${field}'`);
    for (const [role, field] of Object.entries(entity.roles ?? {})) {
      const f = fields.get(field!);
      if (!f) problems.push(`entities.${key}.roles.${role}: unknown field '${field}'`);
      else if (['creatorId', 'threadId', 'parentId'].includes(role) && f.type !== 'ref') {
        problems.push(`entities.${key}.roles.${role}: '${field}' must be a ref field (Coop requires RELATED_ITEM)`);
      }
    }
  }
  for (const [key, action] of Object.entries(config.actions ?? {})) {
    for (const e of action.on) if (!entityKeys.has(e)) problems.push(`actions.${key}.on: unknown entity '${e}'`);
    if (action.then === key) problems.push(`actions.${key}.then: cannot chain to itself`);
    if (action.bank && !bankKeys.has(action.bank)) problems.push(`actions.${key}.bank: unknown bank '${action.bank}'`);
    if (action.target === 'creator' && !action.on.some((e) => config.entities[e]?.kind === 'user')) {
      problems.push(`actions.${key}.target: 'creator' needs the user entity in \`on\``);
    }
  }
  for (const rule of config.rules ?? []) {
    for (const effect of rule.do) if (!actionKeys.has(effect)) problems.push(`rules['${rule.name}'].do: unknown action '${effect}'`);
    if (!config.policies?.[rule.policy]) problems.push(`rules['${rule.name}'].policy: unknown policy '${rule.policy}'`);
    for (const field of [rule.when.field].flat()) {
      const [entity, name] = field.split('.');
      if (!entityKeys.has(entity!) || !(name! in config.entities[entity!]!.fields)) {
        problems.push(`rules['${rule.name}'].when.field: unknown field '${field}'`);
      }
    }
    if (rule.when.matchesBank && !bankKeys.has(rule.when.matchesBank)) {
      problems.push(`rules['${rule.name}'].when.matchesBank: unknown bank '${rule.when.matchesBank}'`);
    }
    if (!rule.when.matchesBank && !rule.when.containsAny?.length) problems.push(`rules['${rule.name}'].when: needs containsAny or matchesBank`);
  }
  for (const s of config.strikes ?? []) {
    for (const effect of s.do) if (!actionKeys.has(effect)) problems.push(`strikes: unknown action '${effect}'`);
  }
  for (const bank of [...(config.media?.gate?.block ?? []), ...(config.media?.gate?.hold ?? [])]) {
    if (!bankKeys.has(bank)) problems.push(`media.gate: unknown bank '${bank}'`);
  }
  if (problems.length) throw new ConfigError(`Invalid tskit config:\n  - ${problems.join('\n  - ')}`);
}
