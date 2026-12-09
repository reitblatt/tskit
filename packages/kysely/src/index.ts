import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { type SqlExecutor, sqlStorage, type Storage } from '@tskit/core';
import { CompiledQuery, type Kysely, type KyselyPlugin, PostgresAdapter, SqliteAdapter, type SqliteDatabase } from 'kysely';

export interface KyselyStorageOptions {
  /** Default `tskit_`. */
  tablePrefix?: string;
  /** Postgres: a schema of its own keeps Prisma Migrate and Drizzle Kit away from the tskit tables. */
  schema?: string;
  /** Skips detection through `db.getExecutor().adapter`. */
  dialect?: 'postgres' | 'sqlite';
  /** Advisory lock class base (Postgres). */
  lockNamespace?: number;
  /** SQLite: how long a wait for the connection, or a hook inside a transaction, may take. Default 5000. */
  waitMs?: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any database schema
type AnyKysely = Kysely<any>;

/** The dialect of `db`, from its adapter (`getExecutor()` is marked internal in Kysely; a test pins it). */
export function detectDialect(db: AnyKysely): 'postgres' | 'sqlite' {
  const adapter = db.getExecutor().adapter;
  if (adapter instanceof PostgresAdapter) return 'postgres';
  if (adapter instanceof SqliteAdapter) return 'sqlite';
  // Another copy of Kysely: compare class names along the prototype chain.
  for (let p = Object.getPrototypeOf(adapter); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    const name = (p as { constructor?: { name?: string } }).constructor?.name;
    if (name === 'PostgresAdapter') return 'postgres';
    if (name === 'SqliteAdapter') return 'sqlite';
  }
  throw new Error("tskit can't tell this Kysely instance's dialect: pass kyselyStorage(db, { dialect: 'postgres' | 'sqlite' })");
}

/**
 * tskit storage on the app's own Kysely instance. Hooks get the app's view of rows (its plugins);
 * library SQL runs without them, on the same connection.
 */
export function kyselyStorage<DB>(db: Kysely<DB>, opts: KyselyStorageOptions = {}): Storage<Kysely<DB>> {
  const dialect = opts.dialect ?? detectDialect(db);
  if (dialect === 'postgres' && db.getExecutor().adapter.supportsMultipleConnections === false) {
    throw new Error('tskit needs a Postgres pool: the dispatch transaction and effects need separate connections');
  }
  const handles = new WeakSet<object>();
  /** Handles whose transaction or hook call has ended: library SQL runs without plugins, so it checks here. */
  const ended = new WeakSet<object>();
  const isolation = new WeakMap<object, string>();
  const raw = (text: string) => CompiledQuery.raw(text, []);

  const executor: SqlExecutor<Kysely<DB>> = {
    dialect,
    multipleConnections: dialect === 'postgres',
    async query(text, params, o = {}) {
      if (o.tx && ended.has(o.tx)) throw new Error(ENDED_MESSAGE);
      const result = await (o.tx ?? db).withoutPlugins().executeQuery(CompiledQuery.raw(text, params), { signal: o.signal });
      return result.rows as Record<string, unknown>[];
    },
    async transaction(fn, o = {}) {
      if (dialect === 'postgres') return db.transaction().setIsolationLevel('read committed').execute((trx) => fn(trx));
      // TransactionBuilder.execute takes no signal; connection().execute does, for the wait on Kysely's mutex.
      return db.connection().execute(
        async (conn) => {
          await conn.executeQuery(raw('BEGIN IMMEDIATE'));
          // Hooks get `c`. Once the transaction has ended, a hook that outlived it (one that timed
          // out) must not write through it: the connection is then another caller's.
          const state = { ended: false };
          const c = conn.withPlugin(endedGuard(state)) as typeof conn;
          handles.add(c);
          try {
            const result = await fn(c);
            await conn.executeQuery(raw('COMMIT'));
            return result;
          } catch (e) {
            await conn.executeQuery(raw('ROLLBACK')).catch(() => {});
            throw e;
          } finally {
            state.ended = true;
            ended.add(c);
            handles.delete(c);
          }
        },
        { signal: o.signal },
      );
    },
    isTransaction: (h): h is Kysely<DB> => (h as Kysely<DB> | null)?.isTransaction === true || (typeof h === 'object' && h !== null && handles.has(h)),
    ...(dialect === 'postgres'
      ? {
          async isolationOf(tx: Kysely<DB>) {
            let level = isolation.get(tx);
            if (!level) {
              const { rows } = await tx.withoutPlugins().executeQuery(raw('SHOW transaction_isolation'));
              level = String((rows[0] as { transaction_isolation?: string }).transaction_isolation);
              isolation.set(tx, level);
            }
            return level;
          },
        }
      : {}),
    // SQLite, library transactions only: an app's own transaction handle stays the app's.
    scopeHandle(h) {
      if (dialect !== 'sqlite' || !handles.has(h)) return { handle: h, end: () => {} };
      const state = { ended: false };
      const scoped = h.withPlugin(endedGuard(state)) as Kysely<DB>;
      handles.add(scoped);
      return {
        handle: scoped,
        end: () => {
          state.ended = true;
          ended.add(scoped);
          handles.delete(scoped);
        },
      };
    },
    isRetryable: (e) => ['40001', '40P01'].includes(String((e as { code?: unknown } | null)?.code)),
  };
  return sqlStorage(executor, { tablePrefix: opts.tablePrefix, schema: opts.schema, lockNamespace: opts.lockNamespace, waitMs: opts.waitMs });
}

const ENDED_MESSAGE = "tskit's transaction has ended: this handle (a hook's { tx } or ctx.tx) can't be used after the hook's call returns or times out";

/**
 * Refuses queries through a SQLite transaction handle after its transaction ended. Kysely runs
 * plugins when it compiles a query (builders, `sql` templates); a precompiled `executeQuery` skips them.
 */
function endedGuard(state: { ended: boolean }): KyselyPlugin {
  return {
    transformQuery(args) {
      if (state.ended) throw new Error(ENDED_MESSAGE);
      return args.node;
    },
    transformResult: async (args) => args.result,
  };
}

/** `new SqliteDialect({ database: nodeSqlite(new DatabaseSync(path)) })`: `node:sqlite` for Kysely, without a native build. */
export function nodeSqlite(db: DatabaseSync): SqliteDatabase {
  return {
    close: () => db.close(),
    prepare(text) {
      const stmt = db.prepare(text);
      const args = (p: ReadonlyArray<unknown>) => p as SQLInputValue[];
      return {
        // True for SELECT and for RETURNING.
        reader: stmt.columns().length > 0,
        all: (p) => stmt.all(...args(p)),
        run: (p) => stmt.run(...args(p)),
        iterate: (p) => stmt.iterate(...args(p)),
      };
    },
  };
}
