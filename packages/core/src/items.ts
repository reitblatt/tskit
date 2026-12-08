import { entityFields, type TrustSafetyConfig } from './config.js';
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
 * App entity data (keyed by the config's field names) → Coop item. Ref fields take app ids,
 * datetimes take Date or ISO strings, media fields take URLs (or anything `mediaUrl` maps).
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
      case 'datetime':
        out[f.name] = v instanceof Date ? v.toISOString() : typeof v === 'number' ? new Date(v).toISOString() : String(v);
        break;
      case 'boolean':
        out[f.name] = Boolean(v);
        break;
      case 'number':
        out[f.name] = Number(v);
        break;
      case 'image':
      case 'video':
      case 'audio':
        if (isHttpUrl(v)) out[f.name] = v;
        else if (mediaUrl) out[f.name] = mediaUrl(ref, f.name, v);
        else throw new Error(`${ref.entity}.${f.name}: not a URL and no mediaUrl() configured`);
        break;
      default:
        out[f.name] = v;
    }
  }
  return { id: toCoopId(config.idPrefix, ref.id), typeId, data: out };
}
