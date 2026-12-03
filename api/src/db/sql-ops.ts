// Schema, rows, tables, export and import for the SQL engines, on top of a Session.
import { fail } from './errors.js';
import { sqliteFiles } from './clients.js';
import type { Dialect, Session } from './sql-session.js';

export interface Column {
  name: string;
  type: string;        // full type as declared: varchar(255), numeric(10,2), enum('a','b')…
  dataType: string;    // base type, lower case: varchar, int, numeric…
  nullable: boolean;
  default: string | null;
  primary: boolean;
  unique: boolean;
  auto: boolean;       // filled by the database (auto increment, serial, identity, generated)
  maxLength: number | null;
  enumValues?: string[];
  fk?: { table: string; column: string };
}
export interface Index { name: string; columns: string[]; unique: boolean; primary: boolean }
export interface TableInfo { name: string; type: 'table' | 'view'; rows: number | null; sizeBytes: number | null }

const SYSTEM_DBS = new Set(['information_schema', 'performance_schema', 'mysql', 'sys']);

// ---- identifiers ----
export function ident(d: Dialect, name: string) {
  if (!name || name.length > 128 || name.includes('\0')) fail(`"${name}" is not a valid name.`);
  return d === 'mysql' ? `\`${name.replace(/`/g, '``')}\`` : `"${name.replace(/"/g, '""')}"`;
}
/** A table, possibly "schema.table" on PostgreSQL. */
export function tableRef(d: Dialect, table: string) {
  if (d === 'postgres' && table.includes('.')) {
    const [schema, ...rest] = table.split('.');
    return `${ident(d, schema)}.${ident(d, rest.join('.'))}`;
  }
  return ident(d, table);
}
const pgSplit = (table: string) => (table.includes('.') ? [table.split('.')[0], table.split('.').slice(1).join('.')] : ['public', table]);
export const placeholder = (d: Dialect, i: number) => (d === 'postgres' ? `$${i}` : '?');

// ---- schema ----
export async function databases(s: Session, ws: string): Promise<string[]> {
  if (s.dialect === 'mysql') return (await s.run('SHOW DATABASES')).rows.map(r => String(r[0])).filter(n => !SYSTEM_DBS.has(n));
  if (s.dialect === 'postgres') return (await s.run('SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname')).rows.map(r => String(r[0]));
  return sqliteFiles(ws);
}

export async function tables(s: Session, db: string): Promise<TableInfo[]> {
  if (s.dialect === 'mysql') {
    const r = await s.run(
      `SELECT table_name, table_type, table_rows, data_length + index_length FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name`, [db]);
    return r.rows.map(x => ({ name: String(x[0]), type: String(x[1]).includes('VIEW') ? 'view' : 'table', rows: x[2] === null ? null : Number(x[2]), sizeBytes: x[3] === null ? null : Number(x[3]) }));
  }
  if (s.dialect === 'postgres') {
    const r = await s.run(`SELECT n.nspname, c.relname, c.relkind, GREATEST(c.reltuples, 0)::bigint, pg_total_relation_size(c.oid)
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p','v','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname <> 'public', n.nspname, c.relname`);
    return r.rows.map(x => ({
      name: x[0] === 'public' ? String(x[1]) : `${x[0]}.${x[1]}`,
      type: x[2] === 'v' || x[2] === 'm' ? 'view' : 'table', rows: Number(x[3]), sizeBytes: Number(x[4]),
    }));
  }
  const r = await s.run(`SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name`);
  return r.rows.map(x => ({ name: String(x[0]), type: x[1] === 'view' ? 'view' : 'table', rows: null, sizeBytes: null }));
}

export async function columns(s: Session, db: string, table: string): Promise<Column[]> {
  const idx = await indexes(s, db, table);
  const uniqueCols = new Set(idx.filter(i => i.unique && i.columns.length === 1).map(i => i.columns[0]));
  if (s.dialect === 'mysql') {
    const r = await s.run(`SELECT column_name, column_type, data_type, is_nullable, column_default, column_key, extra, character_maximum_length
      FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position`, [db, table]);
    const fks = await s.run(`SELECT column_name, referenced_table_name, referenced_column_name FROM information_schema.key_column_usage
      WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL`, [db, table]);
    const fk = new Map(fks.rows.map(x => [String(x[0]), { table: String(x[1]), column: String(x[2]) }]));
    if (!r.rows.length) fail(`Table ${table} was not found.`, 404);
    return r.rows.map(x => {
      const type = String(x[1]);
      const extra = String(x[6] ?? '').toLowerCase();
      return {
        name: String(x[0]), type, dataType: String(x[2]).toLowerCase(), nullable: x[3] === 'YES', default: x[4] === null ? null : String(x[4]),
        primary: x[5] === 'PRI', unique: uniqueCols.has(String(x[0])) || x[5] === 'UNI',
        auto: extra.includes('auto_increment') || extra.includes('generated'),
        maxLength: x[7] === null ? null : Number(x[7]),
        enumValues: /^(enum|set)\(/i.test(type) ? [...type.matchAll(/'((?:[^']|'')*)'/g)].map(m => m[1].replace(/''/g, "'")) : undefined,
        fk: fk.get(String(x[0])),
      };
    });
  }
  if (s.dialect === 'postgres') {
    const [schema, name] = pgSplit(table);
    const reg = `${ident('postgres', schema)}.${ident('postgres', name)}`;
    const r = await s.run(`SELECT a.attname, format_type(a.atttypid, a.atttypmod), t.typname, NOT a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
        a.attidentity, a.attgenerated, t.typtype, CASE WHEN a.atttypmod > 4 AND t.typname IN ('varchar','bpchar') THEN a.atttypmod - 4 END,
        (SELECT array_to_string(array_agg(e.enumlabel ORDER BY e.enumsortorder), E'\\x1f') FROM pg_enum e WHERE e.enumtypid = a.atttypid)
      FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [reg]);
    if (!r.rows.length) fail(`Table ${table} was not found.`, 404);
    const fks = await s.run(`SELECT a.attname, nf.nspname, cf.relname, af.attname FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      JOIN pg_class cf ON cf.oid = c.confrelid JOIN pg_namespace nf ON nf.oid = cf.relnamespace
      JOIN pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = c.confkey[1]
      WHERE c.conrelid = to_regclass($1) AND c.contype = 'f' AND array_length(c.conkey, 1) = 1`, [reg]);
    const fk = new Map(fks.rows.map(x => [String(x[0]), { table: x[1] === 'public' ? String(x[2]) : `${x[1]}.${x[2]}`, column: String(x[3]) }]));
    const pk = new Set(idx.find(i => i.primary)?.columns ?? []);
    return r.rows.map(x => {
      const def = x[4] === null ? null : String(x[4]);
      return {
        name: String(x[0]), type: String(x[1]), dataType: String(x[2]).toLowerCase(), nullable: x[3] === true, default: def,
        primary: pk.has(String(x[0])), unique: uniqueCols.has(String(x[0])),
        auto: !!x[5] || !!x[6] || (def?.startsWith('nextval(') ?? false),
        maxLength: x[8] === null ? null : Number(x[8]),
        enumValues: x[7] === 'e' && x[9] ? String(x[9]).split('\x1f') : undefined,
        fk: fk.get(String(x[0])),
      };
    });
  }
  const r = await s.run(`SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?)`, [table]);
  if (!r.rows.length) fail(`Table ${table} was not found.`, 404);
  const fks = await s.run('SELECT "from", "table", "to" FROM pragma_foreign_key_list(?)', [table]);
  const fk = new Map(fks.rows.map(x => [String(x[0]), { table: String(x[1]), column: x[2] === null ? 'rowid' : String(x[2]) }]));
  const pkCount = r.rows.filter(x => Number(x[4]) > 0).length;
  return r.rows.map(x => {
    const type = String(x[1] ?? '');
    const m = /\((\d+)\)/.exec(type);
    return {
      name: String(x[0]), type, dataType: type.replace(/\(.*$/, '').trim().toLowerCase(), nullable: !Number(x[2]) && !Number(x[4]),
      default: x[3] === null ? null : String(x[3]), primary: Number(x[4]) > 0, unique: uniqueCols.has(String(x[0])),
      // INTEGER PRIMARY KEY is the rowid: SQLite fills it in.
      auto: (Number(x[4]) > 0 && pkCount === 1 && type.toUpperCase() === 'INTEGER') || Number(x[5]) > 1,
      maxLength: m ? Number(m[1]) : null, fk: fk.get(String(x[0])),
    };
  });
}

export async function indexes(s: Session, db: string, table: string): Promise<Index[]> {
  if (s.dialect === 'mysql') {
    const r = await s.run(`SELECT index_name, non_unique, column_name FROM information_schema.statistics
      WHERE table_schema = ? AND table_name = ? ORDER BY index_name, seq_in_index`, [db, table]);
    const map = new Map<string, Index>();
    for (const x of r.rows) {
      const name = String(x[0]);
      const i = map.get(name) ?? { name, columns: [], unique: Number(x[1]) === 0, primary: name === 'PRIMARY' };
      i.columns.push(String(x[2]));
      map.set(name, i);
    }
    return [...map.values()];
  }
  if (s.dialect === 'postgres') {
    const [schema, name] = pgSplit(table);
    const r = await s.run(`SELECT ic.relname, ix.indisunique, ix.indisprimary,
        ARRAY(SELECT pg_get_indexdef(ix.indexrelid, k + 1, true) FROM generate_subscripts(ix.indkey, 1) k ORDER BY k)
      FROM pg_index ix JOIN pg_class ic ON ic.oid = ix.indexrelid WHERE ix.indrelid = to_regclass($1) ORDER BY ix.indisprimary DESC, ic.relname`,
    [`${ident('postgres', schema)}.${ident('postgres', name)}`]);
    return r.rows.map(x => ({ name: String(x[0]), unique: x[1] === true, primary: x[2] === true, columns: parsePgArray(x[3]) }));
  }
  const list = await s.run('SELECT name, "unique", origin FROM pragma_index_list(?)', [table]);
  const out: Index[] = [];
  for (const x of list.rows) {
    const cols = await s.run('SELECT name FROM pragma_index_info(?) ORDER BY seqno', [String(x[0])]);
    out.push({ name: String(x[0]), unique: Number(x[1]) === 1, primary: x[2] === 'pk', columns: cols.rows.map(c => String(c[0])) });
  }
  const pk = (await s.run('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk', [table])).rows.map(c => String(c[0]));
  if (pk.length && !out.some(i => i.primary)) out.unshift({ name: 'PRIMARY', unique: true, primary: true, columns: pk });
  return out;
}

function parsePgArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  const s = String(v ?? '');
  if (s.startsWith('[')) { try { return JSON.parse(s); } catch { /* fall through */ } }
  return s.replace(/^\{|\}$/g, '').split(',').filter(Boolean).map(x => x.replace(/^"|"$/g, ''));
}

/** Catalog row counts are estimates (stale until ANALYZE, none at all on SQLite): count small tables exactly, in one query. */
async function exactCounts(s: Session, db: string, list: TableInfo[]) {
  const small = list.filter(t => t.type === 'table' && (t.rows === null || t.rows < 100_000)).slice(0, 100);
  if (!small.length) return;
  const from = (t: string) => (s.dialect === 'mysql' ? `${ident('mysql', db)}.${ident('mysql', t)}` : tableRef(s.dialect, t));
  const sql = small.map((t, i) => `SELECT ${i} AS i, COUNT(*) AS n FROM ${from(t.name)}`).join(' UNION ALL ');
  try {
    const r = await s.run(sql, [], small.length);
    for (const [i, n] of r.rows) small[Number(i)].rows = Number(n);
  } catch { /* keep the estimates */ }
}

/** The whole tree for the panel: tables with their columns and indexes (capped for huge schemas). */
export async function schema(s: Session, ws: string, db: string) {
  const list = await tables(s, db);
  await exactCounts(s, db, list);
  const detailed = await Promise.all(list.slice(0, 300).map(async t => {
    // One at a time on the same connection would be fine too; the session serialises anyway.
    const [cols, idx] = [await columns(s, db, t.name).catch(() => []), t.type === 'table' ? await indexes(s, db, t.name).catch(() => []) : []];
    return { ...t, columns: cols, indexes: idx };
  }));
  return { databases: await databases(s, ws), tables: detailed };
}

// ---- rows ----
export interface Filter { column: string; op: string; value?: string | null }

/** How rows are identified for edits: the primary key, else a hidden row id (ctid, rowid), else every column. */
async function keyInfo(s: Session, db: string, table: string) {
  const cols = await columns(s, db, table);
  const pk = cols.filter(c => c.primary).map(c => c.name);
  if (pk.length) return { cols, key: pk, hidden: null as string | null };
  if (s.dialect === 'postgres') return { cols, key: ['__rv_ctid'], hidden: 'ctid::text AS __rv_ctid' };
  if (s.dialect === 'sqlite') return { cols, key: ['__rv_rowid'], hidden: 'rowid AS __rv_rowid' };
  return { cols, key: cols.map(c => c.name), hidden: null };
}

function whereFor(s: Session, filters: Filter[], cols: Column[], start = 1) {
  const params: unknown[] = [];
  const parts: string[] = [];
  const names = new Set(cols.map(c => c.name));
  for (const f of filters) {
    if (!names.has(f.column)) fail(`Unknown column ${f.column}.`);
    const c = ident(s.dialect, f.column);
    const asText = s.dialect === 'postgres' ? `${c}::text` : s.dialect === 'mysql' ? `CAST(${c} AS CHAR)` : c;
    const p = () => { params.push(f.value ?? ''); return placeholder(s.dialect, start + params.length - 1); };
    const like = s.dialect === 'postgres' ? 'ILIKE' : 'LIKE';
    switch (f.op) {
      case '=': case '!=': case '<': case '>': case '<=': case '>=':
        parts.push(`${s.dialect === 'postgres' ? asText : c} ${f.op === '!=' ? '<>' : f.op} ${p()}`); break;
      case 'contains': parts.push(`${asText} ${like} ${p()}`); params[params.length - 1] = `%${f.value ?? ''}%`; break;
      case 'starts': parts.push(`${asText} ${like} ${p()}`); params[params.length - 1] = `${f.value ?? ''}%`; break;
      case 'null': parts.push(`${c} IS NULL`); break;
      case 'notnull': parts.push(`${c} IS NOT NULL`); break;
      default: fail(`Unknown filter "${f.op}".`);
    }
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

export async function rows(s: Session, db: string, table: string, o: { page: number; size: number; sort?: string; dir?: 'asc' | 'desc'; filters: Filter[] }) {
  const { cols, key, hidden } = await keyInfo(s, db, table);
  const t = tableRef(s.dialect, table);
  const where = whereFor(s, o.filters, cols);
  if (o.sort && !cols.some(c => c.name === o.sort)) fail(`Unknown column ${o.sort}.`);
  const order = o.sort ? ` ORDER BY ${ident(s.dialect, o.sort)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}` : key.length && !hidden && key.length < cols.length ? ` ORDER BY ${key.map(k => ident(s.dialect, k)).join(', ')}` : '';
  const size = Math.min(Math.max(1, o.size), 1000);
  const offset = Math.max(0, o.page) * size;
  const select = hidden ? `${hidden}, *` : '*';
  const data = await s.run(`SELECT ${s.dialect === 'postgres' && hidden ? `${hidden}, ${t}.*` : select} FROM ${t}${where.sql}${order} LIMIT ${size} OFFSET ${offset}`, where.params, size);
  const count = await s.run(`SELECT COUNT(*) FROM ${t}${where.sql}`, where.params);
  return { columns: cols, key, rows: data.rows, names: data.columns, total: Number(count.rows[0]?.[0] ?? 0), page: o.page, size };
}

function keyWhere(s: Session, key: Record<string, unknown>, start: number) {
  const parts: string[] = [], params: unknown[] = [];
  for (const [k, v] of Object.entries(key)) {
    const col = k === '__rv_ctid' ? 'ctid' : k === '__rv_rowid' ? 'rowid' : ident(s.dialect, k);
    if (v === null) { parts.push(s.dialect === 'mysql' ? `${col} <=> NULL` : `${col} IS NULL`); continue; }
    params.push(v);
    parts.push(`${col} = ${placeholder(s.dialect, start + params.length - 1)}${k === '__rv_ctid' ? '::tid' : ''}`);
  }
  if (!parts.length) fail('Which row? The key is missing.');
  return { sql: parts.join(' AND '), params };
}

function checkColumns(cols: Column[], values: Record<string, unknown>) {
  const names = new Set(cols.map(c => c.name));
  for (const k of Object.keys(values)) if (!names.has(k)) fail(`Unknown column ${k}.`);
}

export async function insertRow(s: Session, db: string, table: string, values: Record<string, unknown>) {
  const cols = await columns(s, db, table);
  checkColumns(cols, values);
  const keys = Object.keys(values);
  const t = tableRef(s.dialect, table);
  const sql = keys.length
    ? `INSERT INTO ${t} (${keys.map(k => ident(s.dialect, k)).join(', ')}) VALUES (${keys.map((_, i) => placeholder(s.dialect, i + 1)).join(', ')})`
    : s.dialect === 'mysql' ? `INSERT INTO ${t} () VALUES ()` : `INSERT INTO ${t} DEFAULT VALUES`;
  return (await s.run(sql, keys.map(k => values[k]))).affected;
}

export async function updateRow(s: Session, db: string, table: string, key: Record<string, unknown>, values: Record<string, unknown>) {
  const cols = await columns(s, db, table);
  checkColumns(cols, values);
  const keys = Object.keys(values);
  if (!keys.length) fail('Nothing to change.');
  const set = keys.map((k, i) => `${ident(s.dialect, k)} = ${placeholder(s.dialect, i + 1)}`).join(', ');
  const w = keyWhere(s, key, keys.length + 1);
  const limit = s.dialect === 'mysql' ? ' LIMIT 1' : '';
  const r = await s.run(`UPDATE ${tableRef(s.dialect, table)} SET ${set} WHERE ${w.sql}${limit}`, [...keys.map(k => values[k]), ...w.params]);
  if (r.affected === 0) fail('That row has changed or is gone. Reload and try again.', 409);
  return r.affected;
}

export async function deleteRows(s: Session, _db: string, table: string, keys: Record<string, unknown>[]) {
  if (!keys.length) fail('Pick rows to delete.');
  if (keys.length > 1000) fail('Delete at most 1000 rows at once.');
  let n = 0;
  for (const key of keys) {
    const w = keyWhere(s, key, 1);
    n += (await s.run(`DELETE FROM ${tableRef(s.dialect, table)} WHERE ${w.sql}${s.dialect === 'mysql' ? ' LIMIT 1' : ''}`, w.params)).affected ?? 0;
  }
  return n;
}

// ---- tables ----
export interface ColumnDef { name: string; type: string; nullable?: boolean; default?: string | null; primary?: boolean; autoIncrement?: boolean; unique?: boolean }

const TYPE = /^[A-Za-z][A-Za-z0-9_ ]*(\([0-9A-Za-z_ ,'.-]*\))?( ?\[\])?( unsigned)?( (with|without) time zone)?$/i;
const RAW_DEFAULT = /^(-?\d+(\.\d+)?|null|true|false|current_timestamp(\(\d?\))?|now\(\)|current_date|current_time|localtimestamp|gen_random_uuid\(\)|uuid\(\)|\(.*\))$/i;

function columnSql(d: Dialect, c: ColumnDef, inlinePk: boolean) {
  if (!TYPE.test(c.type.trim())) fail(`"${c.type}" is not a column type.`);
  let type = c.type.trim();
  const parts = [ident(d, c.name)];
  if (c.autoIncrement) {
    if (d === 'postgres') type = /big/i.test(type) ? 'bigint' : 'integer';
    if (d === 'sqlite') type = 'INTEGER';
  }
  parts.push(type);
  if (c.autoIncrement && d === 'postgres') parts.push('GENERATED BY DEFAULT AS IDENTITY');
  if (inlinePk) parts.push('PRIMARY KEY');
  if (c.autoIncrement && d === 'sqlite' && inlinePk) parts.push('AUTOINCREMENT');
  if (!c.nullable && !inlinePk) parts.push('NOT NULL');
  if (c.default !== undefined && c.default !== null && c.default !== '') {
    parts.push(`DEFAULT ${RAW_DEFAULT.test(c.default.trim()) ? c.default.trim() : `'${c.default.replace(/'/g, "''")}'`}`);
  }
  if (c.autoIncrement && d === 'mysql') parts.push('AUTO_INCREMENT');
  if (c.unique && !c.primary) parts.push('UNIQUE');
  return parts.join(' ');
}

export function createTableSql(d: Dialect, name: string, cols: ColumnDef[]) {
  if (!cols.length) fail('Add at least one column.');
  const pk = cols.filter(c => c.primary);
  // SQLite needs AUTOINCREMENT on the column itself, so a single-column key is written inline.
  const inline = d === 'sqlite' && pk.length === 1;
  const lines = cols.map(c => columnSql(d, c, inline && c.primary === true));
  if (pk.length && !inline) lines.push(`PRIMARY KEY (${pk.map(c => ident(d, c.name)).join(', ')})`);
  return `CREATE TABLE ${tableRef(d, name)} (\n  ${lines.join(',\n  ')}\n)`;
}

export type AlterOp =
  | { op: 'add'; column: ColumnDef }
  | { op: 'drop'; name: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'modify'; name: string; column: ColumnDef }
  | { op: 'renameTable'; to: string }
  | { op: 'addIndex'; name: string; columns: string[]; unique?: boolean }
  | { op: 'dropIndex'; name: string };

export function alterSql(d: Dialect, table: string, ops: AlterOp[]): string[] {
  const t = tableRef(d, table);
  const out: string[] = [];
  for (const o of ops) {
    switch (o.op) {
      case 'add': out.push(`ALTER TABLE ${t} ADD COLUMN ${columnSql(d, { ...o.column, primary: false }, false)}`); break;
      case 'drop': out.push(`ALTER TABLE ${t} DROP COLUMN ${ident(d, o.name)}`); break;
      case 'rename': out.push(`ALTER TABLE ${t} RENAME COLUMN ${ident(d, o.from)} TO ${ident(d, o.to)}`); break;
      case 'renameTable': out.push(d === 'mysql' ? `RENAME TABLE ${t} TO ${ident(d, o.to)}` : `ALTER TABLE ${t} RENAME TO ${ident(d, o.to)}`); break;
      case 'addIndex':
        if (!o.columns.length) fail('Pick the columns of the index.');
        out.push(`CREATE ${o.unique ? 'UNIQUE ' : ''}INDEX ${ident(d, o.name)} ON ${t} (${o.columns.map(c => ident(d, c)).join(', ')})`); break;
      case 'dropIndex':
        out.push(d === 'mysql' ? `DROP INDEX ${ident(d, o.name)} ON ${t}`
          : d === 'postgres' && table.includes('.') ? `DROP INDEX ${ident(d, table.split('.')[0])}.${ident(d, o.name)}` : `DROP INDEX ${ident(d, o.name)}`); break;
      case 'modify': {
        const c = o.column;
        if (d === 'sqlite') fail('SQLite cannot change a column. Add a new column, copy the data, then drop the old one.');
        if (d === 'mysql') {
          out.push(`ALTER TABLE ${t} ${o.name !== c.name ? `CHANGE COLUMN ${ident(d, o.name)}` : 'MODIFY COLUMN'} ${columnSql(d, { ...c, primary: false, unique: false }, false)}`);
        } else {
          if (!TYPE.test(c.type.trim())) fail(`"${c.type}" is not a column type.`);
          const col = ident(d, o.name);
          out.push(`ALTER TABLE ${t} ALTER COLUMN ${col} TYPE ${c.type.trim()} USING ${col}::${c.type.trim()}`);
          out.push(`ALTER TABLE ${t} ALTER COLUMN ${col} ${c.nullable ? 'DROP NOT NULL' : 'SET NOT NULL'}`);
          out.push(c.default ? `ALTER TABLE ${t} ALTER COLUMN ${col} SET DEFAULT ${RAW_DEFAULT.test(c.default.trim()) ? c.default.trim() : `'${c.default.replace(/'/g, "''")}'`}` : `ALTER TABLE ${t} ALTER COLUMN ${col} DROP DEFAULT`);
          if (o.name !== c.name) out.push(`ALTER TABLE ${t} RENAME COLUMN ${col} TO ${ident(d, c.name)}`);
        }
        break;
      }
    }
  }
  return out;
}

// ---- export ----
export const MAX_EXPORT_ROWS = Number(process.env.RV_DB_MAX_EXPORT_ROWS ?? 200_000);

export async function allRows(s: Session, table: string) {
  return s.run(`SELECT * FROM ${tableRef(s.dialect, table)}`, [], MAX_EXPORT_ROWS);
}

export function toCsv(names: string[], data: unknown[][]) {
  const esc = (v: unknown) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [names.map(esc).join(','), ...data.map(r => r.map(esc).join(','))].join('\n') + '\n';
}

export function toJson(names: string[], data: unknown[][]) {
  return JSON.stringify(data.map(r => Object.fromEntries(names.map((n, i) => [n, r[i]]))), null, 2) + '\n';
}

/** A plain SQL dump (structure + data) the same engine can import again. */
export async function dump(s: Session, db: string, only?: string[]): Promise<string> {
  const d = s.dialect;
  const list = (await tables(s, db)).filter(t => !only?.length || only.includes(t.name));
  const out: string[] = [`-- Runverse SQL dump of ${db} (${d}), ${new Date().toISOString()}`, ''];
  const tail: string[] = [];
  if (d === 'mysql') out.push('SET FOREIGN_KEY_CHECKS=0;', "SET NAMES utf8mb4;", '');
  if (d === 'sqlite') out.push('PRAGMA foreign_keys=OFF;', 'BEGIN;', '');
  if (d === 'postgres') {
    const enums = await s.run(`SELECT t.typname, array_to_string(array_agg(quote_literal(e.enumlabel) ORDER BY e.enumsortorder), ', ')
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' GROUP BY t.typname`);
    for (const e of enums.rows) out.push(`DO $$ BEGIN CREATE TYPE ${ident(d, String(e[0]))} AS ENUM (${e[1]}); EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
    if (enums.rows.length) out.push('');
  }
  for (const t of list) {
    const ref = tableRef(d, t.name);
    if (t.type === 'view') {
      if (d === 'mysql') tail.push(`DROP VIEW IF EXISTS ${ref};`, `${String((await s.run(`SHOW CREATE VIEW ${ref}`)).rows[0][1]).replace(/DEFINER=\S+ /, '')};`, '');
      else if (d === 'postgres') tail.push(`CREATE OR REPLACE VIEW ${ref} AS ${String((await s.run('SELECT pg_get_viewdef(to_regclass($1), true)', [ref])).rows[0][0])}`, '');
      else tail.push(`${String((await s.run(`SELECT sql FROM sqlite_master WHERE name = ?`, [t.name])).rows[0][0])};`, '');
      continue;
    }
    out.push(`-- ${t.name}`, `DROP TABLE IF EXISTS ${ref}${d === 'postgres' ? ' CASCADE' : ''};`);
    if (d === 'mysql') out.push(`${String((await s.run(`SHOW CREATE TABLE ${ref}`)).rows[0][1])};`);
    else if (d === 'sqlite') {
      out.push(`${String((await s.run(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, [t.name])).rows[0][0])};`);
      for (const r of (await s.run(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`, [t.name])).rows) tail.push(`${r[0]};`);
    } else {
      const { create, after, seqs } = await pgCreate(s, t.name);
      out.push(...seqs, create);
      tail.push(...after);
    }
    const data = await allRows(s, t.name);
    const cols = data.columns.map(c => ident(d, c)).join(', ');
    for (let i = 0; i < data.rows.length; i += 100) {
      const chunk = data.rows.slice(i, i + 100).map(r => `(${r.map(v => literalFor(s, v)).join(', ')})`);
      out.push(`INSERT INTO ${ref} (${cols}) VALUES\n${chunk.join(',\n')};`);
    }
    if (d === 'postgres') {
      for (const c of await columns(s, db, t.name)) {
        if (c.auto) tail.push(`SELECT setval(pg_get_serial_sequence('${ref.replace(/'/g, "''")}', '${c.name.replace(/'/g, "''")}'), COALESCE((SELECT MAX(${ident(d, c.name)}) FROM ${ref}), 0) + 1, false);`);
      }
    }
    out.push('');
  }
  out.push(...tail);
  if (d === 'mysql') out.push('SET FOREIGN_KEY_CHECKS=1;');
  if (d === 'sqlite') out.push('COMMIT;');
  return out.join('\n') + '\n';
}

function literalFor(s: Session, v: unknown) {
  if (typeof v === 'string' && v.startsWith('\\x') && /^\\x[0-9a-f]*$/.test(v)) {
    const hex = v.slice(2);
    return s.dialect === 'postgres' ? `'\\x${hex}'::bytea` : `X'${hex}'`;
  }
  return s.literal(v);
}

async function pgCreate(s: Session, table: string) {
  const [schema, name] = pgSplit(table);
  const reg = `${ident('postgres', schema)}.${ident('postgres', name)}`;
  const cols = await s.run(`SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [reg]);
  const seqs: string[] = [];
  const lines = cols.rows.map(c => {
    let line = `${ident('postgres', String(c[0]))} ${c[1]}`;
    if (c[4] === 'a') line += ' GENERATED ALWAYS AS IDENTITY';
    else if (c[4] === 'd') line += ' GENERATED BY DEFAULT AS IDENTITY';
    else if (c[5] === 's') line += ` GENERATED ALWAYS AS (${c[3]}) STORED`;
    else if (c[3] !== null) {
      const m = /^nextval\('([^']+)'::regclass\)$/.exec(String(c[3]));
      if (m) seqs.push(`CREATE SEQUENCE IF NOT EXISTS ${m[1]};`);
      line += ` DEFAULT ${c[3]}`;
    }
    if (c[2] === true) line += ' NOT NULL';
    return line;
  });
  const cons = await s.run(`SELECT conname, contype, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = to_regclass($1) ORDER BY contype <> 'p', conname`, [reg]);
  const after: string[] = [];
  for (const c of cons.rows) {
    const def = `CONSTRAINT ${ident('postgres', String(c[0]))} ${c[2]}`;
    if (c[1] === 'f') after.push(`ALTER TABLE ${reg} ADD ${def};`);
    else lines.push(def);
  }
  const idx = await s.run(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2
    AND indexname NOT IN (SELECT conname FROM pg_constraint WHERE conrelid = to_regclass($3))`, [schema, name, reg]);
  for (const i of idx.rows) after.push(`${i[0]};`);
  return { create: `CREATE TABLE ${reg} (\n  ${lines.join(',\n  ')}\n);`, after, seqs };
}

// ---- import ----
export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], field = '', i = 0, quoted = false;
  const t = text.replace(/^﻿/, '');
  // The delimiter is whichever of , ; or tab appears most in the first line.
  const first = t.slice(0, t.indexOf('\n') < 0 ? t.length : t.indexOf('\n'));
  const delim = [',', ';', '\t'].map(d => [d, first.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  while (i < t.length) {
    const c = t[i];
    if (quoted) {
      if (c === '"') { if (t[i + 1] === '"') { field += '"'; i += 2; continue; } quoted = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"' && field === '') { quoted = true; i++; continue; }
    if (c === delim) { row.push(field); field = ''; i++; continue; }
    if (c === '\n' || c === '\r') {
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') out.push(row);
      row = [];
      i += c === '\r' && t[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); out.push(row); }
  return out;
}

/** Inserts CSV rows (first line = column names) into an existing table, in one transaction. */
export async function importCsv(s: Session, db: string, table: string, text: string, skipAuto = false) {
  const data = parseCsv(text);
  if (data.length < 2) fail('The CSV file needs a header line and at least one row.');
  const header = data[0].map(h => h.trim());
  const cols = await columns(s, db, table);
  const byName = new Map(cols.map(c => [c.name.toLowerCase(), c]));
  // skipAuto: let the database number the rows (an exported id column would clash with existing rows).
  const used = header.map(h => { const c = byName.get(h.toLowerCase()); return c && skipAuto && c.auto ? undefined : c; });
  const unknown = header.filter((h, i) => !used[i] && !(skipAuto && byName.get(h.toLowerCase())?.auto));
  if (unknown.length === header.length) fail(`None of the CSV columns (${header.slice(0, 5).join(', ')}) are in ${table}.`);
  const keep = used.map((c, i) => (c ? i : -1)).filter(i => i >= 0);
  const textual = (c: Column) => /char|text|clob|string|json|enum|set|uuid/i.test(c.type);
  const t = tableRef(s.dialect, table);
  const names = keep.map(i => ident(s.dialect, used[i]!.name)).join(', ');
  await s.run(s.dialect === 'mysql' ? 'START TRANSACTION' : 'BEGIN');
  let n = 0;
  try {
    for (let r = 1; r < data.length; r += 100) {
      const chunk = data.slice(r, r + 100);
      const params: unknown[] = [];
      const values = chunk.map(row => `(${keep.map(i => {
        const raw = row[i] ?? '';
        const c = used[i]!;
        params.push(raw === '\\N' || raw === 'NULL' || (raw === '' && !textual(c)) ? null : raw);
        return placeholder(s.dialect, params.length);
      }).join(', ')})`);
      await s.run(`INSERT INTO ${t} (${names}) VALUES ${values.join(', ')}`, params);
      n += chunk.length;
    }
    await s.run('COMMIT');
  } catch (err) {
    await s.run('ROLLBACK').catch(() => {});
    throw err;
  }
  return { inserted: n, skippedColumns: unknown };
}
