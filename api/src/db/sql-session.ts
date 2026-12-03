// One way to run SQL on MariaDB, PostgreSQL and SQLite: a session runs statements and returns rows as arrays.
import type { Connection } from 'mysql2';
import type pg from 'pg';
import Cursor from 'pg-cursor';
import { mysqlConnection, pgClient, sqliteOpen, withTimeout, QUERY_TIMEOUT_MS } from './clients.js';
import { fail } from './errors.js';

export type Dialect = 'mysql' | 'postgres' | 'sqlite';
export type SqlEngine = 'mariadb' | 'postgres' | 'sqlite';
export const dialectOf = (e: SqlEngine): Dialect => (e === 'mariadb' ? 'mysql' : e);

export interface Result {
  statement: string;
  columns: string[];
  /** Column types as the driver reports them (for alignment and export). */
  types: string[];
  rows: unknown[][];
  /** More rows existed than the limit allowed. */
  truncated: boolean;
  /** Rows changed by INSERT/UPDATE/DELETE. */
  affected: number | null;
  ms: number;
}

export interface Session {
  dialect: Dialect;
  run(sql: string, params?: unknown[], limit?: number): Promise<Result>;
  /** Runs a whole script at once (imports). */
  script(sql: string): Promise<void>;
  /** Quotes a value as an SQL literal (dumps). */
  literal(v: unknown): string;
  close(): Promise<void>;
}

export const MAX_ROWS = Number(process.env.RV_DB_MAX_ROWS ?? 5000);

/** JSON-friendly cell values: Dates as text, bytes as hex, big numbers as strings, objects as JSON. */
export function cell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString();
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `\\x${Buffer.from(v).toString('hex')}`;
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

const QUERY_LIKE = /^\s*(\(\s*)*(select|with|table|values|show|explain|describe|desc|pragma)\b/i;

export async function openSession(engine: SqlEngine, ws: string, db: string, opts: { timeoutMs?: number } = {}): Promise<Session> {
  const timeoutMs = opts.timeoutMs ?? QUERY_TIMEOUT_MS;
  if (engine === 'mariadb') return mysqlSession(await mysqlConnection(ws, db || undefined, { timeoutMs }), ws, db, timeoutMs);
  if (engine === 'postgres') return pgSession(await pgClient(ws, db || 'app', { timeoutMs }), timeoutMs);
  return sqliteSession(ws, db || 'database.sqlite');
}

function mysqlSession(conn: Connection, ws: string, db: string, timeoutMs: number): Session {
  return {
    dialect: 'mysql',
    run(sql, params = [], limit = MAX_ROWS) {
      const started = Date.now();
      return withTimeout(new Promise<Result>((resolve, reject) => {
        const rows: unknown[][] = [];
        let columns: string[] = [], types: string[] = [], affected: number | null = null, truncated = false, isRows = false;
        const q = conn.query({ sql, values: params, rowsAsArray: true });
        q.on('error', reject);
        q.on('fields', (f?: { name: string; columnType?: number; type?: number }[]) => {
          if (!f) return; // INSERT/UPDATE report no fields
          isRows = true;
          columns = f.map(x => x.name);
          types = f.map(x => mysqlType(x.columnType ?? x.type ?? 0));
        });
        q.on('result', (r: unknown) => {
          if (Array.isArray(r)) {
            if (rows.length < limit) rows.push(r.map(cell)); else truncated = true;
          } else if (r && typeof r === 'object' && 'affectedRows' in r) {
            affected = (r as { affectedRows: number }).affectedRows;
          }
        });
        q.on('end', () => resolve({ statement: sql, columns: isRows ? columns : [], types, rows, truncated, affected, ms: Date.now() - started }));
      }), timeoutMs + 2000).catch(err => { if ((err as { status?: number }).status === 408) conn.destroy(); throw err; });
    },
    async script(sql) {
      // A separate connection that accepts several statements at once.
      const multi = await mysqlConnection(ws, db || undefined, { multi: true, timeoutMs: Math.max(timeoutMs, 120_000) });
      try { await new Promise<void>((resolve, reject) => multi.query(sql, err => (err ? reject(err) : resolve()))); } finally { multi.destroy(); }
    },
    literal: v => (v === null || v === undefined ? 'NULL' : typeof v === 'boolean' ? (v ? '1' : '0') : conn.escape(v)),
    close: async () => { conn.destroy(); },
  };
}

// mysql2 column type ids → coarse names for the grid.
function mysqlType(t: number): string {
  if ([1, 2, 3, 8, 9, 13, 16].includes(t)) return 'int';
  if ([0, 4, 5, 246].includes(t)) return 'number';
  if ([7, 10, 11, 12, 14].includes(t)) return 'date';
  if (t === 245) return 'json';
  if ([249, 250, 251, 252].includes(t)) return 'text';
  return 'text';
}

function pgSession(client: pg.Client, timeoutMs: number): Session {
  return {
    dialect: 'postgres',
    async run(sql, params = [], limit = MAX_ROWS) {
      const started = Date.now();
      if (QUERY_LIKE.test(sql)) {
        // A cursor reads only as many rows as the limit allows.
        const cursor = client.query(new Cursor(sql, params, { rowMode: 'array' }));
        try {
          const rows = await withTimeout(cursor.read(limit + 1), timeoutMs + 2000);
          const fields = ((cursor as unknown as { _result?: { fields?: { name: string; dataTypeID: number }[] } })._result?.fields) ?? [];
          const truncated = rows.length > limit;
          return {
            statement: sql, columns: fields.map(f => f.name), types: fields.map(f => pgType(f.dataTypeID)),
            rows: (truncated ? rows.slice(0, limit) : rows).map((r: unknown[]) => r.map(cell)), truncated, affected: null, ms: Date.now() - started,
          };
        } finally { await cursor.close().catch(() => {}); }
      }
      const res = await withTimeout(client.query({ text: sql, values: params, rowMode: 'array' }), timeoutMs + 2000);
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      const rows = (last.rows ?? []) as unknown[][];
      return {
        statement: sql, columns: (last.fields ?? []).map((f: { name: string }) => f.name), types: (last.fields ?? []).map((f: { dataTypeID: number }) => pgType(f.dataTypeID)),
        rows: rows.slice(0, limit).map(r => r.map(cell)), truncated: rows.length > limit,
        affected: last.fields?.length ? null : last.rowCount ?? null, ms: Date.now() - started,
      };
    },
    async script(sql) {
      await client.query('SET statement_timeout = 120000');
      await client.query(sql); // simple protocol: several statements at once
    },
    literal: v => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : client.escapeLiteral(String(v))),
    close: () => client.end().catch(() => {}),
  };
}

function pgType(oid: number): string {
  if ([20, 21, 23, 26].includes(oid)) return 'int';
  if ([700, 701, 1700, 790].includes(oid)) return 'number';
  if ([1082, 1083, 1114, 1184, 1266].includes(oid)) return 'date';
  if ([114, 3802].includes(oid)) return 'json';
  if (oid === 16) return 'bool';
  return 'text';
}

async function sqliteSession(ws: string, name: string): Promise<Session> {
  const file = await sqliteOpen(ws, name);
  const { db } = file;
  let changed = false;
  db.exec('PRAGMA foreign_keys = ON');
  return {
    dialect: 'sqlite',
    async run(sql, params = [], limit = MAX_ROWS) {
      const started = Date.now();
      const stmt = db.prepare(sql);
      const cols = (stmt as unknown as { columns(): { name: string; type: string | null }[] }).columns();
      if (cols.length) {
        (stmt as unknown as { setReturnArrays(on: boolean): void }).setReturnArrays(true);
        const rows: unknown[][] = [];
        let truncated = false;
        for (const r of stmt.iterate(...(params as never[]))) {
          if (rows.length >= limit) { truncated = true; break; }
          rows.push((r as unknown as unknown[]).map(cell));
        }
        // PRAGMAs and RETURNING can still change data.
        if (/^\s*(insert|update|delete|replace|pragma)/i.test(sql)) changed = true;
        return { statement: sql, columns: cols.map(c => c.name), types: cols.map(c => sqliteType(c.type)), rows, truncated, affected: null, ms: Date.now() - started };
      }
      const r = stmt.run(...(params as never[]));
      changed = true;
      return { statement: sql, columns: [], types: [], rows: [], truncated: false, affected: Number(r.changes), ms: Date.now() - started };
    },
    async script(sql) { db.exec(sql); changed = true; },
    literal: v => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? '1' : '0') : `'${String(v).replace(/'/g, "''")}'`),
    async close() {
      try { if (changed) await file.save(); } finally { await file.close(); }
    },
  };
}

function sqliteType(t: string | null): string {
  const s = (t ?? '').toLowerCase();
  if (s.includes('int')) return 'int';
  if (/real|floa|doub|num|dec/.test(s)) return 'number';
  if (/date|time/.test(s)) return 'date';
  if (s.includes('bool')) return 'bool';
  return 'text';
}

/** Splits a script into statements, keeping quotes, comments and PostgreSQL $tag$ bodies intact. */
export function splitStatements(sql: string, dialect: Dialect): string[] {
  const out: string[] = [];
  let start = 0, i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i], d = sql[i + 1];
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < n) {
        if (sql[i] === '\\' && dialect === 'mysql') { i += 2; continue; }
        if (sql[i] === q) { if (sql[i + 1] === q) { i += 2; continue; } break; }
        i++;
      }
      i++;
    } else if (c === '-' && d === '-' || (c === '#' && dialect === 'mysql')) {
      while (i < n && sql[i] !== '\n') i++;
    } else if (c === '/' && d === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === '$' && dialect === 'postgres') {
      const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        i = end < 0 ? n : end + m[0].length;
      } else i++;
    } else if (c === ';') {
      out.push(sql.slice(start, i));
      start = ++i;
    } else i++;
  }
  out.push(sql.slice(start));
  return out.map(s => s.trim()).filter(s => s && !/^(--[^\n]*\n?|#[^\n]*\n?|\/\*[\s\S]*?\*\/|\s)*$/.test(s));
}

/** Runs the statements of the query editor one by one; stops at the first error. */
export async function runScript(s: Session, sql: string, limit: number) {
  const statements = splitStatements(sql, s.dialect);
  if (!statements.length) fail('Write a query first.');
  if (statements.length > 200) fail('Run at most 200 statements at once (use Import for longer scripts).');
  const results: Result[] = [];
  for (const st of statements) {
    try {
      results.push(await s.run(st, [], limit));
    } catch (err) {
      return { results, error: { message: (err as Error).message, statement: st, index: results.length } };
    }
  }
  return { results, error: null };
}
