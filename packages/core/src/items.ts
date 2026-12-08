import { type EntityConfig, entityFields, type ParsedField, type TrustSafetyConfig } from './config.js';
import type { CoopItem } from './coop.js';
import { type EntityRef, toCoopId } from './refs.js';
import type { TrustSafetyState } from './state.js';

export type EntityData = Record<string, unknown>;

export type MediaUrlFn = (ref: EntityRef, field: string, value: unknown) => string;

const isHttpUrl = (v: unknown): v is string => typeof v === 'string' && /^https?:\/\//.test(v);

/** Id of a `ref:` field value: an app id, or a ref/object with `id`. */
export function refValueId(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'object' && 'id' in value) return String((value as { id: unknown }).id);
  return String(value);
}

/**
 * Coop's DATETIME coercion (date-fns `parseJSON`, then `toISOString()`): `YYYY-MM-DD[T ]hh:mm:ss`,
 * optional fraction (first 3 digits kept), optional `Z` or `±hh[:]mm`; no offset means UTC.
 * Anything else Coop rejects. Returns the ISO string Coop stores, or null.
 */
export function coopDateTime(v: string): string | null {
  const m = v.match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{0,7}))?(?:Z|(.)(\d{2}):?(\d{2})?)?/);
  if (!m) return null;
  const sign = m[8] === '-' ? -1 : 1;
  const d = new Date(
    Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]! - (+m[9]! || 0) * sign, +m[5]! - (+m[10]! || 0) * sign, +m[6]!, +((m[7] || '0') + '00').substring(0, 3)),
  );
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Coop's BOOLEAN coercion: booleans, and 'true'/'1'/'false'/'0' in any case. Anything else ('no',
 * 'off') is sent as it is, for Coop to reject (the outbox parks the row), rather than guessed at.
 */
function coopBoolean(v: unknown): unknown {
  if (typeof v === 'boolean') return v;
  const s = String(v).toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return v;
}

const MEDIA = new Set(['image', 'video', 'audio']);
const BLANK_IS_MISSING = new Set(['datetime', 'url', 'email', 'ip', 'image', 'video', 'audio']);

/**
 * A field value in the form Coop stores it (server/services/itemProcessingService/fieldTypeHandlers.ts),
 * so what the outbox sent can be compared with item data Coop sends back. Undefined: Coop treats
 * it as missing. Media stays a URL string here; Coop stores `{ url }`.
 */
function coopValue(f: ParsedField, v: unknown): unknown {
  if (v === undefined || v === null) return undefined;
  if (BLANK_IS_MISSING.has(f.type) && typeof v === 'string' && v.trim() === '') return undefined;
  switch (f.type) {
    case 'datetime':
      if (v instanceof Date) return v.toISOString();
      if (typeof v === 'number') return new Date(v).toISOString();
      // An unparseable string is sent as it is: Coop rejects it and the outbox parks the row.
      return coopDateTime(String(v)) ?? String(v);
    case 'boolean':
      return coopBoolean(v);
    case 'number':
      return Number(v);
    case 'id':
      return typeof v === 'number' ? String(v) : v;
    case 'email':
    case 'ip':
      return typeof v === 'string' ? v.trim() : v;
    default:
      return v;
  }
}

/**
 * App entity data (keyed by the config's field names) → Coop item. Ref fields take app ids,
 * datetimes take Date, epoch ms or the strings Coop accepts, media fields take URLs (or anything
 * `mediaUrl` maps). Values are sent in the form Coop stores them.
 */
export function toCoopItem(
  config: TrustSafetyConfig,
  state: Pick<TrustSafetyState, 'itemTypes'>,
  ref: EntityRef,
  data: EntityData,
  mediaUrl?: MediaUrlFn,
): CoopItem {
  const entity = config.entities[ref.entity];
  if (!entity) throw new Error(`unknown entity '${ref.entity}'`);
  const typeId = state.itemTypes[ref.entity];
  if (!typeId) throw new Error(`no Coop item type for '${ref.entity}' in the state file: run \`tskit sync\``);
  const out: Record<string, unknown> = {};
  for (const f of entityFields(entity)) {
    const v = data[f.name];
    if (v === undefined || v === null) continue;
    switch (f.type) {
      case 'ref': {
        const id = refValueId(v)!;
        out[f.name] = { id: toCoopId(config.idPrefix, id), typeId: state.itemTypes[f.ref!] };
        break;
      }
      case 'image':
      case 'video':
      case 'audio':
        if (isHttpUrl(v)) out[f.name] = v;
        else if (mediaUrl) out[f.name] = mediaUrl(ref, f.name, v);
        else throw new Error(`${ref.entity}.${f.name}: not a URL and no mediaUrl() configured`);
        break;
      default: {
        const value = coopValue(f, v);
        if (value !== undefined) out[f.name] = value;
      }
    }
  }
  return { id: toCoopId(config.idPrefix, ref.id), typeId, data: out };
}

/** A field value as compared between versions; media by URL without its query (URLs get re-signed). */
function comparable(f: ParsedField, v: unknown): string | undefined {
  if (MEDIA.has(f.type)) {
    const url = v && typeof v === 'object' ? (v as { url?: unknown }).url : v;
    if (typeof url !== 'string' || !url.trim()) return undefined;
    try {
      const u = new URL(url);
      return JSON.stringify(u.origin + u.pathname);
    } catch {
      return JSON.stringify(url);
    }
  }
  if (f.type === 'ref') {
    if (!v || typeof v !== 'object') return undefined;
    const r = v as { id?: unknown; typeId?: unknown };
    return JSON.stringify([String(r.id), String(r.typeId)]);
  }
  const value = coopValue(f, v);
  if (value === undefined) return undefined;
  // Rows sent before values were normalized: compare datetimes as instants.
  if (f.type === 'datetime' && typeof value === 'string') return JSON.stringify(coopDateTime(value) ?? value);
  return JSON.stringify(value);
}

/**
 * Whether item data Coop sent back (an Ignore body's `data`) is the version the app sent (an
 * outbox `items` payload's data). Every schema field is compared, missing on either side
 * included, except `ignore` (fields that don't make a new version for a moderator).
 */
export function sameItemVersion(entity: EntityConfig, sent: EntityData, coopData: EntityData, ignore: ReadonlySet<string> = new Set()): boolean {
  return entityFields(entity)
    .filter((f) => !ignore.has(f.name))
    .every((f) => comparable(f, sent[f.name]) === comparable(f, coopData[f.name]));
}
