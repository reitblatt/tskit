// R3: Coop's Ignore body names no version, so the item data it carries is compared with what was sent.
import { createHash } from 'node:crypto';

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
 * R3: the version of Coop-shaped item data (`toCoopItem(…).data`, or an Ignore body's `data`):
 * SHA-256 over every schema field's comparable value, except the `isDeleted` role (the owner
 * deleting the item doesn't change what the moderator judged) and the entity's `unversioned` fields.
 */
export function versionHash(entity: EntityConfig, coopData: EntityData): string {
  const skip = new Set([...(entity.roles?.isDeleted ? [entity.roles.isDeleted] : []), ...(entity.unversioned ?? [])]);
  const values = entityFields(entity)
    .filter((f) => !skip.has(f.name))
    .map((f) => [f.name, comparable(f, coopData[f.name]) ?? null]);
  return createHash('sha256').update(JSON.stringify(values)).digest('base64url');
}
