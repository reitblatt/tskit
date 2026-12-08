import { type FindOptions, SCHEMA, type Storage, type TableName, type Tables } from './storage.js';

/** In-process storage for tests and prototypes. Transactions roll back on throw. */
export function memoryStorage(): Storage {
  let tables = Object.fromEntries(Object.keys(SCHEMA).map((t) => [t, new Map<string, Record<string, unknown>>()])) as Record<
    TableName,
    Map<string, Record<string, unknown>>
  >;
  const clone = <T>(v: T): T => structuredClone(v);

  return {
    insert(table, row) {
      const t = tables[table];
      if (t.has(row.id)) throw new Error(`${table}: duplicate id ${row.id}`);
      t.set(row.id, clone(row as unknown as Record<string, unknown>));
    },
    update(table, id, patch) {
      const row = tables[table].get(id);
      if (row) Object.assign(row, clone(patch));
    },
    get(table, id) {
      const row = tables[table].get(id);
      return row ? (clone(row) as never) : undefined;
    },
    find<T extends TableName>(table: T, where: Partial<Tables[T]>, opts: FindOptions<Tables[T]> = {}) {
      let rows = [...tables[table].values()].filter((row) =>
        Object.entries(where).every(([k, v]) => (v === null ? row[k] == null : row[k] === v)),
      );
      if (opts.orderBy) {
        const k = opts.orderBy;
        rows.sort((a, b) => ((a[k] as number) < (b[k] as number) ? -1 : (a[k] as number) > (b[k] as number) ? 1 : 0) * (opts.desc ? -1 : 1));
      }
      if (opts.limit) rows = rows.slice(0, opts.limit);
      return rows.map((r) => clone(r) as unknown as Tables[T]);
    },
    deleteBefore(table, column, before, where = {}) {
      let n = 0;
      for (const [id, row] of tables[table]) {
        const v = row[column];
        if (v != null && (v as number | string) < before && Object.entries(where).every(([k, w]) => (w === null ? row[k] == null : row[k] === w))) {
          tables[table].delete(id);
          n++;
        }
      }
      return n;
    },
    transaction(fn) {
      const snapshot = clone(tables);
      try {
        return fn();
      } catch (e) {
        tables = snapshot;
        throw e;
      }
    },
  };
}
