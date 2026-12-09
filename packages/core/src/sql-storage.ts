import { compileMigrations, type ColumnType, MIGRATIONS, type Migration, namer, preambleSql, schemaOf } from './migrations.js';
import {
  ConnectionTimeoutError,
  fnv1a32,
  type FindOptions,
  type IsolationLevel,
  LOCK_KINDS,
  type LockKind,
  LockTimeout,
  type OutboxRow,
  type Storage,
  type StorageOps,
  type StorageTx,
  type TableName,
  type Tables,
  type Where,
} from './storage.js';

export interface SqlExecutor<Tx = unknown> {
  readonly dialect: 'postgres' | 'sqlite';
  /** Default: `$n` on Postgres, `?` on SQLite. */
  readonly placeholders?: 'dollar' | 'question';
  readonly multipleConnections: boolean;
  /** One statement on `tx` (without the app's plugins), or autocommit; returns SELECT or RETURNING rows, else []. */
  query(sql: string, params: unknown[], opts?: { tx?: Tx; signal?: AbortSignal }): Promise<Record<string, unknown>[]>;
  /** Postgres: READ COMMITTED. SQLite: BEGIN IMMEDIATE; `signal` cancels waiting for the connection. `fn` gets the hook handle. */
  transaction<R>(fn: (tx: Tx) => Promise<R>, opts?: { signal?: AbortSignal }): Promise<R>;
  /** App transactions, plus handles this executor created. */
  isTransaction(handle: unknown): handle is Tx;
  /** Postgres: `SHOW transaction_isolation`. */
  isolationOf?(tx: Tx): Promise<string>;
  /** Postgres 40001, 40P01. */
  isRetryable(e: unknown): boolean;
}

export interface SqlStorageOptions {
  tablePrefix?: string;
  /** Postgres only. */
  schema?: string;
  /** Advisory lock class base; each lock kind adds its index. Default 0x74736b00. */
  lockNamespace?: number;
  /** Single connection: bound on waits for the connection and on hooks. Default 5000. */
  waitMs?: number;
  /** Tests: another migration list. */
  migrations?: Migration[];
}

const OPS = { lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;

/** Storage over any SQL driver: the SQL is generated here, for Postgres and SQLite. */
export function sqlStorage<Tx>(ex: SqlExecutor<Tx>, opts: SqlStorageOptions = {}): Storage<Tx> {
  const { dialect } = ex;
  const names = namer({ dialect, tablePrefix: opts.tablePrefix, schema: opts.schema });
  const migrations = opts.migrations ?? MIGRATIONS;
  const tables = schemaOf(migrations);
  const dollar = (ex.placeholders ?? (dialect === 'postgres' ? 'dollar' : 'question')) === 'dollar';
  const lockBase = opts.lockNamespace ?? 0x74736b00;
  const waitMs = opts.waitMs ?? 5_000;
  const single = !ex.multipleConnections;

  const columnsOf = (table: string) => {
    const t = tables.get(table);
    if (!t) throw new Error(`unknown table ${table}`);
    return t;
  };
  const col = (table: string, field: string) => {
    const c = columnsOf(table).get(field);
    if (!c) throw new Error(`${table}: unknown column ${field}`);
    return c;
  };
  const encode = (type: ColumnType, v: unknown): unknown => {
    if (v === undefined || v === null) return null;
    if (type === 'json') return JSON.stringify(v);
    if (type === 'bool') return dialect === 'postgres' ? Boolean(v) : v ? 1 : 0;
    return v;
  };
  const decode = <T extends TableName>(table: T, row: Record<string, unknown>): Tables[T] => {
    const out: Record<string, unknown> = {};
    for (const [field, { column, type }] of columnsOf(table)) {
      if (!(column in row)) continue;
      const v = row[column];
      out[field] =
        v === null || v === undefined
          ? null
          : type === 'json'
            ? JSON.parse(v as string)
            : type === 'bool'
              ? v === true || v === 1 || v === '1' || v === 't'
              : type === 'int' || type === 'bigint' || type === 'identity'
                ? Number(v)
                : v;
    }
    return out as unknown as Tables[T];
  };

  class Sql {
    params: unknown[] = [];
    p(v: unknown) {
      this.params.push(v);
      return dollar ? `$${this.params.length}` : '?';
    }
    where(table: string, where: Record<string, unknown>, alias = ''): string {
      const parts = Object.entries(where).map(([field, cond]) => {
        const { column, type } = col(table, field);
        const c = `${alias}"${column}"`;
        if (cond === null) return `${c} IS NULL`;
        if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
          const [op, v] = Object.entries(cond)[0] as [string, unknown];
          if (op === 'in') {
            const list = v as unknown[];
            return list.length ? `${c} IN (${list.map((x) => this.p(encode(type, x))).join(', ')})` : '1 = 0';
          }
          if (op in OPS) return `${c} ${OPS[op as keyof typeof OPS]} ${this.p(encode(type, v))}`;
        }
        return `${c} = ${this.p(encode(type, cond))}`;
      });
      return parts.length ? parts.join(' AND ') : '1 = 1';
    }
  }

  const timeoutSignal = () => (single ? AbortSignal.timeout(waitMs) : undefined);
  const busy = () => new ConnectionTimeoutError(`a transaction holds the only database connection (waited ${waitMs} ms)`);

  async function run(q: string, params: unknown[], tx: Tx | undefined): Promise<Record<string, unknown>[]> {
    const signal = tx === undefined ? timeoutSignal() : undefined;
    try {
      return await ex.query(q, params, { tx, signal });
    } catch (e) {
      if (signal?.aborted && (e === signal.reason || ['TimeoutError', 'AbortError'].includes((e as Error)?.name))) throw busy();
      throw e;
    }
  }

  function ops(tx: Tx | undefined): StorageOps {
    const q = (s: string, p: unknown[]) => run(s, p, tx);
    return {
      async insert(table, row, o) {
        const entries = Object.entries(row as Record<string, unknown>).filter(([, v]) => v !== undefined);
        const s = new Sql();
        const cols = entries.map(([f]) => `"${col(table, f).column}"`);
        const vals = entries.map(([f, v]) => s.p(encode(col(table, f).type, v)));
        const conflict = o?.onConflict === 'nothing' ? ' ON CONFLICT DO NOTHING' : '';
        const rows = await q(`INSERT INTO ${names.qualify(table)} (${cols.join(', ')}) VALUES (${vals.join(', ')})${conflict} RETURNING id`, s.params);
        return rows.length > 0;
      },
      async get(table, id) {
        const rows = await q(`SELECT * FROM ${names.qualify(table)} WHERE id = ${dollar ? '$1' : '?'}`, [id]);
        return rows[0] ? decode(table, rows[0]) : undefined;
      },
      async find<T extends TableName>(table: T, where: Where<Tables[T]>, o: FindOptions<Tables[T]> = {}) {
        const s = new Sql();
        const select = o.columns?.length ? o.columns.map((f) => `"${col(table, f).column}"`).join(', ') : '*';
        let sql = `SELECT ${select} FROM ${names.qualify(table)} WHERE ${s.where(table, where as Record<string, unknown>)}`;
        if (o.orderBy) sql += ` ORDER BY "${col(table, o.orderBy).column}" ${o.desc ? 'DESC' : 'ASC'}`;
        if (o.limit !== undefined) sql += ` LIMIT ${Math.max(0, Math.trunc(Number(o.limit)))}`;
        return (await q(sql, s.params)).map((r) => decode(table, r));
      },
      async count(table, where) {
        const s = new Sql();
        const rows = await q(`SELECT count(*) AS n FROM ${names.qualify(table)} WHERE ${s.where(table, where as Record<string, unknown>)}`, s.params);
        return Number(rows[0]?.n ?? 0);
      },
      async update(table, where, patch) {
        if (!Object.keys(where).length) throw new Error(`update ${table}: empty where`);
        const s = new Sql();
        const sets = Object.entries(patch as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .map(([f, v]) => `"${col(table, f).column}" = ${s.p(encode(col(table, f).type, v))}`);
        if (!sets.length) throw new Error(`update ${table}: empty patch`);
        const sql = `UPDATE ${names.qualify(table)} SET ${sets.join(', ')} WHERE ${s.where(table, where as Record<string, unknown>)} RETURNING id`;
        return (await q(sql, s.params)).map((r) => String(r.id));
      },
      async delete(table, where, o) {
        const s = new Sql();
        const limit = Math.max(1, Math.trunc(o?.limit ?? 1000));
        const t = names.qualify(table);
        const sql = `DELETE FROM ${t} WHERE id IN (SELECT id FROM ${t} WHERE ${s.where(table, where as Record<string, unknown>)} LIMIT ${limit}) RETURNING id`;
        return (await q(sql, s.params)).length;
      },
      async dueOutboxHeads(now, limit, key) {
        const s = new Sql();
        const t = names.qualify('outbox');
        const n = s.p(now);
        const sql =
          `SELECT o.* FROM ${t} o WHERE o.status = 'pending' AND o.next_attempt_at <= ${n} AND o.lease_until < ${dollar ? n : s.p(now)}` +
          (key === undefined ? '' : ` AND o.order_key = ${s.p(key)}`) +
          ` AND NOT EXISTS (SELECT 1 FROM ${t} p WHERE p.order_key = o.order_key AND p.status = 'pending' AND p.pos < o.pos)` +
          ` ORDER BY o.pos LIMIT ${Math.max(1, Math.trunc(limit))}`;
        return (await q(sql, s.params)).map((r) => decode('outbox', r) as OutboxRow);
      },
    };
  }

  let savepoints = 0;
  function txOf(handle: Tx, owned: boolean): StorageTx {
    return {
      ...ops(handle),
      handle,
      async lock(kind: LockKind, key: string, o?: { timeoutMs?: number }) {
        if (dialect !== 'postgres') return;
        const params = [lockBase + LOCK_KINDS.indexOf(kind), fnv1a32(key)];
        const p = dollar ? ['$1', '$2'] : ['?', '?'];
        if (o?.timeoutMs === undefined) {
          await run(`SELECT pg_advisory_xact_lock(${p[0]}::int4, ${p[1]}::int4)`, params, handle);
          return;
        }
        if (!owned) throw new Error('lock timeouts are for library-owned transactions');
        const deadline = Date.now() + o.timeoutMs;
        for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
          const [row] = await run(`SELECT pg_try_advisory_xact_lock(${p[0]}::int4, ${p[1]}::int4) AS ok`, params, handle);
          if (row?.ok === true || row?.ok === 't') return;
          if (Date.now() + wait > deadline) throw new LockTimeout(`timed out after ${o.timeoutMs} ms waiting for the ${kind} lock on ${key}`);
          await new Promise((r) => setTimeout(r, wait));
        }
      },
      async savepoint<R>(fn: () => Promise<R>): Promise<R> {
        const name = `tskit_sp_${++savepoints}`;
        await run(`SAVEPOINT ${name}`, [], handle);
        try {
          const result = await fn();
          await run(`RELEASE SAVEPOINT ${name}`, [], handle);
          return result;
        } catch (e) {
          await run(`ROLLBACK TO SAVEPOINT ${name}`, [], handle);
          await run(`RELEASE SAVEPOINT ${name}`, [], handle);
          throw e;
        }
      },
    };
  }

  async function exists(table: string, tx?: Tx): Promise<boolean> {
    const p = dollar ? '$1' : '?';
    if (dialect === 'postgres') return (await run(`SELECT to_regclass(${p}::text) AS r`, [names.qualify(table)], tx))[0]?.r != null;
    return (await run(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${p}`, [names.prefix + table], tx)).length > 0;
  }
  const prototypeError = () =>
    new Error(`prototype tskit tables found: drop the ${names.prefix}* tables or use a new database file`);

  const storage: Storage<Tx> = {
    dialect,
    multipleConnections: ex.multipleConnections,
    waitMs,
    ...ops(undefined),
    async transaction<R>(fn: (tx: StorageTx) => Promise<R>, o: { join?: Tx; retry?: boolean; isolation?: readonly IsolationLevel[] } = {}) {
      if (o.join !== undefined) {
        if (!ex.isTransaction(o.join)) throw new TypeError('tx is not a transaction handle: pass the transaction (e.g. a Kysely Transaction), not the database');
        if (o.isolation && dialect === 'postgres' && ex.isolationOf) {
          const level = (await ex.isolationOf(o.join)).toLowerCase();
          if (!o.isolation.includes(level as IsolationLevel)) {
            throw new Error(`a transaction at ${level.toUpperCase()} isolation can't be joined here: use ${o.isolation.map((l) => l.toUpperCase()).join(' or ')}`);
          }
        }
        return fn(txOf(o.join, false));
      }
      const attempts = dialect === 'postgres' && o.retry !== false ? 3 : 1;
      for (let attempt = 1; ; attempt++) {
        const signal = timeoutSignal();
        try {
          return await ex.transaction((h) => fn(txOf(h, true)), { signal });
        } catch (e) {
          if (signal?.aborted && (e === signal.reason || ['TimeoutError', 'AbortError'].includes((e as Error)?.name))) throw busy();
          if (attempt < attempts && ex.isRetryable(e)) continue;
          throw e;
        }
      }
    },
    async missingMigrations() {
      if (!(await exists('migrations'))) {
        if (await exists('outbox')) throw prototypeError();
        return migrations.map((m) => m.id);
      }
      const applied = new Set((await run(`SELECT id FROM ${names.qualify('migrations')}`, [], undefined)).map((r) => String(r.id)));
      return migrations.map((m) => m.id).filter((id) => !applied.has(id));
    },
    async migrate() {
      const compiled = compileMigrations({ dialect, tablePrefix: opts.tablePrefix, schema: opts.schema }, migrations);
      return storage.transaction(async (t) => {
        await t.lock('migrate', '');
        const h = t.handle as Tx;
        if (!(await exists('migrations', h)) && (await exists('outbox', h))) throw prototypeError();
        for (const s of preambleSql({ dialect, tablePrefix: opts.tablePrefix, schema: opts.schema })) await run(s, [], h);
        const applied = new Set((await run(`SELECT id FROM ${names.qualify('migrations')}`, [], h)).map((r) => String(r.id)));
        const done: string[] = [];
        for (const m of compiled) {
          if (applied.has(m.id)) continue;
          for (const s of m.sql) await run(s, [], h);
          done.push(m.id);
        }
        return done;
      });
    },
  };
  return storage;
}
