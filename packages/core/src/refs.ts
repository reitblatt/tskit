export interface EntityRef<E extends string = string> {
  entity: E;
  id: string;
}

export function ref<E extends string>(entity: E, id: string): EntityRef<E> {
  return { entity, id: String(id) };
}

/** `'post:p_1'` */
export function formatRef(r: EntityRef): string {
  return `${r.entity}:${r.id}`;
}

export function parseRef(s: string): EntityRef | null {
  const i = s.indexOf(':');
  if (i <= 0 || i === s.length - 1) return null;
  return { entity: s.slice(0, i), id: s.slice(i + 1) };
}

export function sameRef(a: EntityRef | undefined | null, b: EntityRef | undefined | null): boolean {
  return Boolean(a && b && a.entity === b.entity && a.id === b.id);
}

/** Coop keeps item history forever: an optional prefix keeps a reset dev DB from inheriting it. */
export function toCoopId(prefix: string | undefined, id: string): string {
  return prefix ? `${prefix}${id}` : id;
}

export function fromCoopId(prefix: string | undefined, coopId: string): string | null {
  if (!prefix) return coopId;
  return coopId.startsWith(prefix) ? coopId.slice(prefix.length) : null;
}
