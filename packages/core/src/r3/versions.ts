// R3: Coop's Ignore body names no version, so the item data it carries is compared with what was sent.
import { type EntityConfig, entityFields, type ParsedField } from '../config.js';
import { coopDateTime, coopValue, type EntityData, MEDIA } from '../items.js';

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
