/** Column types; `iso` is text in time order. */
export type ColumnType = 'text' | 'iso' | 'json' | 'int' | 'bigint' | 'bool';

export interface Column {
  /** snake_case column name. */
  name: string;
  type: ColumnType;
  nullable?: boolean;
  default?: number | boolean | string;
}

export type Step =
  | { op: 'createTable'; table: string; columns: Column[]; primaryKey?: string }
  | { op: 'addColumn'; table: string; column: Column }
  | { op: 'dropColumn'; table: string; column: string }
  | { op: 'createIndex'; table: string; name: string; columns: string[]; unique?: boolean; where?: string }
  | { op: 'dropIndex'; table: string; name: string }
  | { op: 'raw'; postgres: string; sqlite: string };

export interface Migration {
  id: string;
  steps: Step[];
}

export type SqlDialect = 'postgres' | 'sqlite';

/** `'text'`, `'text?'` (nullable), `'bigint=0'` (default). */
function columns(spec: Record<string, string>): Column[] {
  return Object.entries(spec).map(([name, s]) => {
    const m = /^(\w+)(\?)?(?:=(.+))?$/.exec(s)!;
    const def = m[3] === undefined ? undefined : /^-?\d+$/.test(m[3]) ? Number(m[3]) : m[3] === 'true' || m[3] === 'false' ? m[3] === 'true' : m[3];
    return { name, type: m[1] as ColumnType, ...(m[2] ? { nullable: true } : {}), ...(def === undefined ? {} : { default: def }) };
  });
}

/** Primary key `id` unless `primaryKey` names another column. */
export const createTable = (table: string, spec: Record<string, string>, opts: { primaryKey?: string } = {}): Step => ({
  op: 'createTable',
  table,
  columns: columns(spec),
  ...(opts.primaryKey ? { primaryKey: opts.primaryKey } : {}),
});
export const addColumn = (table: string, name: string, spec: string): Step => ({ op: 'addColumn', table, column: columns({ [name]: spec })[0]! });
export const dropColumn = (table: string, column: string): Step => ({ op: 'dropColumn', table, column });
export const createIndex = (table: string, cols: string[], opts: { unique?: boolean; where?: string; name?: string } = {}): Step => ({
  op: 'createIndex',
  table,
  name: opts.name ?? cols.join('_'),
  columns: cols,
  ...(opts.unique ? { unique: true } : {}),
  ...(opts.where ? { where: opts.where } : {}),
});
export const dropIndex = (table: string, name: string): Step => ({ op: 'dropIndex', table, name });
export const raw = (sql: { postgres: string; sqlite: string }): Step => ({ op: 'raw', ...sql });

export const MIGRATIONS: Migration[] = [
  {
    id: '0001_init',
    steps: [
      createTable(
        'items',
        {
          ref: 'text', sent_version: 'text?', sent_seq: 'bigint?', queued_gen: 'bigint=0', done_gen: 'bigint=0', rejected_at: 'iso?', updated_at: 'iso',
          next_attempt_at: 'bigint=0', claimed_until: 'bigint?', attempts: 'int=0', last_error: 'text?',
        },
        { primaryKey: 'ref' },
      ),
      createIndex('items', ['next_attempt_at'], { where: 'queued_gen > done_gen', name: 'due' }),
      createTable('webhook_events', {
        id: 'text', event_id: 'text', hash: 'text', delivery_id: 'text?', kind: 'text', ref: 'text?', body: 'text', signature: 'text?',
        received_at: 'bigint', processed_at: 'bigint?', outcome: 'text?', error: 'text?', banked: 'json?',
      }),
      createIndex('webhook_events', ['hash']),
      createIndex('webhook_events', ['event_id']),
      createIndex('webhook_events', ['delivery_id']),
      createIndex('webhook_events', ['received_at']),
      createTable('enforcements', {
        id: 'text', ref: 'text', effect: 'text', coop_action_id: 'text?', policies: 'json', decided_by: 'text', actor: 'text?',
        reason: 'text?', subject: 'text?', state: 'text?', appealable: 'bool', banked: 'json?', event_hashes: 'json?', created_at: 'iso',
        reversed_at: 'iso?', seq: 'bigint', reversed_seq: 'bigint?',
      }),
      createIndex('enforcements', ['ref']),
      createIndex('enforcements', ['subject']),
      createTable('reports', {
        id: 'text', reporter: 'text', target: 'text', policy: 'text', details: 'text', status: 'text', coop_report_id: 'text?',
        resolution: 'text?', created_at: 'iso', resolved_at: 'iso?', payload: 'json',
        next_attempt_at: 'bigint', claimed_until: 'bigint?', attempts: 'int=0', last_error: 'text?',
      }),
      createIndex('reports', ['next_attempt_at'], { where: "status = 'pending'", name: 'due' }),
      createIndex('reports', ['reporter', 'created_at']),
      createIndex('reports', ['target', 'status']),
      createIndex('reports', ['reporter', 'target'], { unique: true, where: "status IN ('pending', 'submitted')", name: 'open_reporter_target' }),
      createTable('appeals', {
        id: 'text', enforcement_id: 'text', user_id: 'text', reason: 'text', status: 'text', created_at: 'iso', decided_at: 'iso?', payload: 'json',
        coop_appeal_id: 'text?', next_attempt_at: 'bigint', claimed_until: 'bigint?', attempts: 'int=0', last_error: 'text?',
      }),
      createIndex('appeals', ['next_attempt_at'], { where: "status = 'pending'", name: 'due' }),
      createIndex('appeals', ['enforcement_id'], { unique: true }),
      createIndex('appeals', ['user_id']),
      createTable('notifications', {
        id: 'text', seq: 'bigint', user_id: 'text', kind: 'text', message: 'text', link: 'text?', ref: 'text?', created_at: 'iso', read_at: 'iso?',
      }),
      createIndex('notifications', ['user_id', 'seq']),
      createIndex('notifications', ['user_id', 'read_at']),
    ],
  },
];

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

export interface Naming {
  dialect: SqlDialect;
  tablePrefix?: string;
  /** Postgres only. */
  schema?: string;
}

export function namer(n: Naming) {
  const prefix = n.tablePrefix ?? 'tskit_';
  if (n.schema && n.dialect !== 'postgres') throw new Error('schema is Postgres-only: use tablePrefix on SQLite');
  const schema = n.schema ? `${quoteIdent(n.schema)}.` : '';
  return {
    prefix,
    schema: n.schema,
    qualify: (table: string) => `${schema}${quoteIdent(prefix + table)}`,
    index: (table: string, name: string) => quoteIdent(`${prefix}${table}_${name}`),
    qualifiedIndex: (table: string, name: string) => `${schema}${quoteIdent(`${prefix}${table}_${name}`)}`,
  };
}

function sqlType(dialect: SqlDialect, c: Column): string {
  if (dialect === 'postgres') {
    const t = { text: 'text', json: 'text', iso: 'text COLLATE "C"', int: 'integer', bigint: 'bigint', bool: 'boolean' }[c.type];
    const def = c.default === undefined ? '' : ` DEFAULT ${typeof c.default === 'string' ? `'${c.default.replace(/'/g, "''")}'` : String(c.default)}`;
    return `${t}${c.nullable ? '' : ' NOT NULL'}${def}`;
  }
  const t = c.type === 'int' || c.type === 'bigint' || c.type === 'bool' ? 'INTEGER' : 'TEXT';
  const v = c.default === true ? 1 : c.default === false ? 0 : c.default;
  const def = v === undefined ? '' : ` DEFAULT ${typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : String(v)}`;
  return `${t}${c.nullable ? '' : ' NOT NULL'}${def}`;
}

/** SQL for the migrations table and the schema, run before any migration. */
export function preambleSql(n: Naming): string[] {
  const names = namer(n);
  return [
    ...(n.schema ? [`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(n.schema)}`] : []),
    `CREATE TABLE IF NOT EXISTS ${names.qualify('migrations')} (id ${n.dialect === 'postgres' ? 'text' : 'TEXT'} PRIMARY KEY, applied_at ${n.dialect === 'postgres' ? 'text' : 'TEXT'} NOT NULL)`,
  ];
}

const NOW_ISO = {
  postgres: `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  sqlite: `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
};

/** Each migration's statements for one dialect, prefix and schema, ending with its `migrations` row. */
export function compileMigrations(n: Naming, migrations: Migration[] = MIGRATIONS): { id: string; sql: string[] }[] {
  const names = namer(n);
  // Indexes by table, so that dropColumn on SQLite can drop the column's indexes first.
  const indexes = new Map<string, Map<string, string[]>>();
  const tableIndexes = (t: string) => indexes.get(t) ?? indexes.set(t, new Map()).get(t)!;
  return migrations.map((m) => {
    const sql: string[] = [];
    for (const s of m.steps) {
      switch (s.op) {
        case 'createTable': {
          const cols = s.columns.map((c) => `${quoteIdent(c.name)} ${sqlType(n.dialect, c)}`);
          cols.push(`PRIMARY KEY (${quoteIdent(s.primaryKey ?? 'id')})`);
          sql.push(`CREATE TABLE ${names.qualify(s.table)} (${cols.join(', ')})`);
          break;
        }
        case 'addColumn':
          sql.push(`ALTER TABLE ${names.qualify(s.table)} ADD COLUMN ${quoteIdent(s.column.name)} ${sqlType(n.dialect, s.column)}`);
          break;
        case 'dropColumn':
          if (n.dialect === 'sqlite') {
            for (const [name, cols] of tableIndexes(s.table)) {
              if (!cols.includes(s.column)) continue;
              sql.push(`DROP INDEX ${names.qualifiedIndex(s.table, name)}`);
              tableIndexes(s.table).delete(name);
            }
          }
          sql.push(`ALTER TABLE ${names.qualify(s.table)} DROP COLUMN ${quoteIdent(s.column)}`);
          break;
        case 'createIndex':
          tableIndexes(s.table).set(s.name, s.columns);
          sql.push(
            `CREATE ${s.unique ? 'UNIQUE ' : ''}INDEX ${names.index(s.table, s.name)} ON ${names.qualify(s.table)} (${s.columns.map(quoteIdent).join(', ')})${s.where ? ` WHERE ${s.where}` : ''}`,
          );
          break;
        case 'dropIndex':
          tableIndexes(s.table).delete(s.name);
          sql.push(`DROP INDEX ${names.qualifiedIndex(s.table, s.name)}`);
          break;
        case 'raw':
          sql.push(s[n.dialect]);
          break;
      }
    }
    sql.push(`INSERT INTO ${names.qualify('migrations')} (id, applied_at) VALUES ('${m.id.replace(/'/g, "''")}', ${NOW_ISO[n.dialect]})`);
    return { id: m.id, sql };
  });
}

/** What `tskit migrations sql` prints: the preamble and every migration after `since`. */
export function migrationsSql(n: Naming & { since?: string }, migrations: Migration[] = MIGRATIONS): string {
  const compiled = compileMigrations(n, migrations);
  const from = n.since ? compiled.findIndex((m) => m.id === n.since) + 1 : 0;
  if (n.since && from === 0) throw new Error(`unknown migration ${n.since}`);
  const body = compiled.slice(from).map((m) => `-- ${m.id}\n${m.sql.map((s) => `${s};`).join('\n')}`);
  return `${[`-- tskit schema (${n.dialect})`, ...preambleSql(n).map((s) => `${s};`), ...body].join('\n')}\n`;
}

/** What `tskit migrations sql --out <dir>` writes: one file per migration after `since`, each with the preamble. */
export function migrationFiles(n: Naming & { since?: string }, migrations: Migration[] = MIGRATIONS): { name: string; sql: string }[] {
  const compiled = compileMigrations(n, migrations);
  const from = n.since ? compiled.findIndex((m) => m.id === n.since) + 1 : 0;
  if (n.since && from === 0) throw new Error(`unknown migration ${n.since}`);
  const preamble = preambleSql(n).map((s) => `${s};`);
  return compiled.slice(from).map((m) => ({
    name: `tskit_${m.id}.sql`,
    sql: `${[`-- tskit ${m.id} (${n.dialect})`, ...preamble, ...m.sql.map((s) => `${s};`)].join('\n')}\n`,
  }));
}

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** The current columns of each table (field name → column and type), replayed from the migrations. */
export function schemaOf(migrations: Migration[] = MIGRATIONS): Map<string, Map<string, { column: string; type: ColumnType }>> {
  const tables = new Map<string, Map<string, { column: string; type: ColumnType }>>();
  const add = (t: string, c: Column) => tables.get(t)!.set(camel(c.name), { column: c.name, type: c.type });
  for (const m of migrations) {
    for (const s of m.steps) {
      if (s.op === 'createTable') {
        tables.set(s.table, new Map());
        for (const c of s.columns) add(s.table, c);
      } else if (s.op === 'addColumn') add(s.table, s.column);
      else if (s.op === 'dropColumn') tables.get(s.table)!.delete(camel(s.column));
    }
  }
  return tables;
}

/** Applies the missing tskit migrations (`tskit migrate` from code). Returns the ids applied. */
export const migrate = (storage: { migrate(): Promise<string[]> }): Promise<string[]> => storage.migrate();
