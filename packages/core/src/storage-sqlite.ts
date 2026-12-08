import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { type FindOptions, SCHEMA, type Storage, type TableName, type Tables } from './storage.js';

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * `node:sqlite` storage. Pass the app's own `DatabaseSync` so outbox writes can share
 * its transactions, or a file path for a separate database.
 */
export function sqliteStorage(dbOrPath: DatabaseSync | string): Storage & { db: DatabaseSync } {
  let db: DatabaseSync;
  if (typeof dbOrPath === 'string') {
    if (dbOrPath !== ':memory:') mkdirSync(dirname(dbOrPath), { recursive: true });
    db = new DatabaseSync(dbOrPath);
    db.exec('PRAGMA journal_mode = WAL');
  } else {
    db = dbOrPath;
  }

  for (const [table, { columns, indexes }] of Object.entries(SCHEMA)) {
    const cols = Object.entries(columns).map(([name, type]) => {
      const sqlType = type === 'int' || type === 'bool' ? 'INTEGER' : 'TEXT';
      return `${quote(name)} ${sqlType}${name === 'id' ? ' PRIMARY KEY' : ''}`;
    });
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${cols.join(', ')})`);
    // Tables created by an older version: add the columns it didn't have.
    const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of Object.entries(columns)) {
      if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${quote(name)} ${type === 'int' || type === 'bool' ? 'INTEGER' : 'TEXT'}`);
    }
    for (const idx of indexes) {
      db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${idx.join('_')} ON ${table} (${idx.map(quote).join(', ')})`);
    }
  }

  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  const prepare = (sql: string) => {
    let s = statements.get(sql);
    if (!s) statements.set(sql, (s = db.prepare(sql)));
    return s;
  };

  function encode(table: TableName, row: Record<string, unknown>): Record<string, SQLInputValue> {
    const columns = SCHEMA[table].columns as Record<string, string>;
    const out: Record<string, SQLInputValue> = {};
    for (const [k, v] of Object.entries(row)) {
      const type = columns[k];
      if (!type) throw new Error(`${table}: unknown column ${k}`);
      if (v === undefined || v === null) out[k] = null;
      else if (type === 'json') out[k] = JSON.stringify(v);
      else if (type === 'bool') out[k] = v ? 1 : 0;
      else out[k] = v as SQLInputValue;
    }
    return out;
  }

  function decode<T extends TableName>(table: T, row: Record<string, unknown> | undefined): Tables[T] | undefined {
    if (!row) return undefined;
    const columns = SCHEMA[table].columns as Record<string, string>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      const type = columns[k];
      out[k] = v === null ? null : type === 'json' ? JSON.parse(v as string) : type === 'bool' ? Boolean(v) : v;
    }
    return out as unknown as Tables[T];
  }

  let depth = 0;

  return {
    db,
    insert(table, row) {
      const values = encode(table, row as unknown as Record<string, unknown>);
      const keys = Object.keys(values);
      prepare(`INSERT INTO ${table} (${keys.map(quote).join(', ')}) VALUES (${keys.map((k) => `:${k}`).join(', ')})`).run(values);
    },
    update(table, id, patch) {
      const values = encode(table, patch as Record<string, unknown>);
      const keys = Object.keys(values);
      if (!keys.length) return;
      prepare(`UPDATE ${table} SET ${keys.map((k) => `${quote(k)} = :${k}`).join(', ')} WHERE id = :__id`).run({ ...values, __id: id });
    },
    get(table, id) {
      return decode(table, prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined);
    },
    find<T extends TableName>(table: T, where: Partial<Tables[T]>, opts: FindOptions<Tables[T]> = {}) {
      const values = encode(table, where as Record<string, unknown>);
      const clauses = Object.entries(values).map(([k, v]) => (v === null ? `${quote(k)} IS NULL` : `${quote(k)} = :${k}`));
      const params = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null));
      let sql = `SELECT * FROM ${table}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}`;
      if (opts.orderBy) sql += ` ORDER BY ${quote(opts.orderBy)} ${opts.desc ? 'DESC' : 'ASC'}`;
      if (opts.limit) sql += ` LIMIT ${Number(opts.limit)}`;
      return (prepare(sql).all(params) as Record<string, unknown>[]).map((r) => decode(table, r)!);
    },
    deleteBefore(table, column, before, where = {}) {
      const values = encode(table, where as Record<string, unknown>);
      const clauses = Object.entries(values).map(([k, v]) => (v === null ? `${quote(k)} IS NULL` : `${quote(k)} = :${k}`));
      const params = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null));
      const sql = `DELETE FROM ${table} WHERE ${[`${quote(column)} < :__before`, ...clauses].join(' AND ')}`;
      return Number(prepare(sql).run({ ...params, __before: before }).changes);
    },
    busy: () => depth === 0 && db.isTransaction,
    transaction(fn) {
      // Nested calls (or an app transaction already open) join the outer one.
      if (depth > 0 || db.isTransaction) return fn();
      depth++;
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      } finally {
        depth--;
      }
    },
  };
}
