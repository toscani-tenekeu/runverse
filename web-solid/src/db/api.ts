// Client for /api/ws/:id/db — the Databases panel.
import { load, save } from '../storage';
import { workspaceToken } from '../project/api';

export type EngineId = 'mariadb' | 'postgres' | 'mongo' | 'redis' | 'sqlite';
export type SqlEngine = 'mariadb' | 'postgres' | 'sqlite';
export type Status = 'running' | 'starting' | 'downloading' | 'stopping' | 'removing' | 'stopped' | 'error';
export const isSqlEngine = (e: EngineId): e is SqlEngine => e === 'mariadb' || e === 'postgres' || e === 'sqlite';

export interface ConnInfo { host: string; port: number; user: string; password: string; database: string; url: string }
export interface EngineState {
  engine: EngineId;
  name: string;
  status: Status;
  info: ConnInfo;
  createdAt: number;
  error?: string;
  image?: string;
  limits?: { memoryMb: number; cpus: number; pids: number; diskMb: number; diskCapped: boolean };
}
export interface Overview {
  engines: EngineState[];
  available: { engine: EngineId; name: string; added: boolean }[];
  dotenv: string;
  envSh: string;
  docker: boolean;
}
export interface Usage { memoryMb?: number | null; memoryLimitMb?: number | null; pids?: number | null; disk: { usedMb: number; sizeMb: number | null } | null }

export interface Column {
  name: string; type: string; dataType: string; nullable: boolean; default: string | null;
  primary: boolean; unique: boolean; auto: boolean; maxLength: number | null; enumValues?: string[]; fk?: { table: string; column: string };
}
export interface Index { name: string; columns: string[]; unique: boolean; primary: boolean }
export interface Table { name: string; type: 'table' | 'view'; rows: number | null; sizeBytes: number | null; columns: Column[]; indexes: Index[] }
export interface Schema { databases: string[]; tables: Table[]; missing?: boolean }
export interface Result { statement: string; columns: string[]; types: string[]; rows: unknown[][]; truncated: boolean; affected: number | null; ms: number }
export interface QueryReply { results: Result[]; error: { message: string; statement: string; index: number } | null; statements?: string[] }
export interface Rows { columns: Column[]; key: string[]; rows: unknown[][]; names: string[]; total: number; page: number; size: number }
export interface Filter { column: string; op: string; value?: string | null }
export interface ColumnDef { name: string; type: string; nullable?: boolean; default?: string | null; primary?: boolean; autoIncrement?: boolean; unique?: boolean }
export type AlterOp =
  | { op: 'add'; column: ColumnDef } | { op: 'drop'; name: string } | { op: 'rename'; from: string; to: string }
  | { op: 'modify'; name: string; column: ColumnDef } | { op: 'renameTable'; to: string }
  | { op: 'addIndex'; name: string; columns: string[]; unique?: boolean } | { op: 'dropIndex'; name: string };
export interface CommandInfo {
  id: string; label: string; description: string; group: 'Inspect' | 'Manage' | 'Danger'; danger?: boolean;
  params?: { name: string; label: string; kind: 'name' | 'password' | 'table' | 'text'; placeholder?: string }[];
  preview: string[];
}
export interface MongoCollection { name: string; type: string; count: number | null; sizeBytes: number | null; indexes: { name: string; keys: Record<string, unknown>; unique: boolean }[] }
export interface MongoSchema { databases: { name: string; collections: MongoCollection[] }[] }
export interface RedisKey { key: string; type: string; ttlMs: number }
export interface RedisValue { key: string; type: string; ttlMs: number; length: number; value: unknown; truncated: boolean }

/** Until workspaces live on the server, the browser keeps one id for its databases. */
export function devWorkspaceId(): string {
  let id = load<string>('rv-db-workspace');
  if (!id || !/^[a-z0-9-]{4,40}$/.test(id)) {
    id = `dev-${Math.random().toString(36).slice(2, 10)}`;
    save('rv-db-workspace', JSON.stringify(id));
  }
  return id;
}

async function call<T>(ws: string, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`/api/ws/${encodeURIComponent(ws)}/db${path}`, {
    method: init?.method ?? (init?.body ? 'POST' : 'GET'),
    headers: { ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}), 'x-workspace-token': workspaceToken(ws) ?? '' },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 401) dispatchEvent(new Event('rv-unauthorized'));
  const body = await res.json().catch(() => ({ message: `The server returned ${res.status}.` }));
  if (!res.ok) throw new Error(body.message ?? `The server returned ${res.status}.`);
  return body as T;
}

const q = (o: Record<string, string | number | undefined | null>) =>
  '?' + Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');

export const dbApi = (ws: string) => ({
  overview: () => call<Overview>(ws, ''),
  add: (e: EngineId) => call(ws, `/${e}`, { method: 'POST', body: {} }),
  remove: (e: EngineId) => call(ws, `/${e}`, { method: 'DELETE', body: { confirm: e } }),
  action: (e: EngineId, a: 'start' | 'stop' | 'restart') => call(ws, `/${e}/${a}`, { method: 'POST', body: {} }),
  startAll: () => call(ws, '/start', { method: 'POST', body: {} }),
  usage: (e: EngineId) => call<Usage>(ws, `/${e}/usage`),
  applyEnv: (path = '.env') => call<{ path: string; content: string }>(ws, '/env', { method: 'POST', body: { path } }),

  commands: (e: EngineId) => call<CommandInfo[]>(ws, `/${e}/commands`),
  runCommand: (e: EngineId, id: string, db: string, params: Record<string, string>) =>
    call<QueryReply & { reply?: unknown; statements: string[] }>(ws, `/${e}/commands/${id}`, { method: 'POST', body: { db, params } }),

  schema: (e: SqlEngine, db: string) => call<Schema>(ws, `/${e}/schema${q({ db })}`),
  rows: (e: SqlEngine, db: string, table: string, o: { page: number; size: number; sort?: string; dir?: string; filters: Filter[] }) =>
    call<Rows>(ws, `/${e}/rows${q({ db, table, page: o.page, size: o.size, sort: o.sort, dir: o.dir, filters: o.filters.length ? JSON.stringify(o.filters) : undefined })}`),
  insertRow: (e: SqlEngine, db: string, table: string, values: Record<string, unknown>) => call(ws, `/${e}/rows`, { method: 'POST', body: { db, table, values } }),
  updateRow: (e: SqlEngine, db: string, table: string, key: Record<string, unknown>, values: Record<string, unknown>) => call(ws, `/${e}/rows`, { method: 'PATCH', body: { db, table, key, values } }),
  deleteRows: (e: SqlEngine, db: string, table: string, keys: Record<string, unknown>[]) => call<{ affected: number }>(ws, `/${e}/rows`, { method: 'DELETE', body: { db, table, keys } }),
  query: (e: SqlEngine, db: string, sql: string, limit: number, explain = false) => call<QueryReply>(ws, `/${e}/query`, { method: 'POST', body: { db, sql, limit, explain } }),
  createTable: (e: SqlEngine, db: string, name: string, columns: ColumnDef[], preview = false) => call<{ statements: string[] }>(ws, `/${e}/tables`, { method: 'POST', body: { db, name, columns, preview } }),
  alterTable: (e: SqlEngine, db: string, table: string, ops: AlterOp[], preview = false) => call<{ statements: string[] }>(ws, `/${e}/tables`, { method: 'PATCH', body: { db, table, ops, preview } }),
  dropTable: (e: SqlEngine, db: string, table: string, view = false) => call(ws, `/${e}/tables`, { method: 'DELETE', body: { db, table, confirm: table, view } }),
  exportUrl: (e: SqlEngine, db: string, format: 'sql' | 'csv' | 'json', table?: string) => `/api/ws/${encodeURIComponent(ws)}/db/${e}/export${q({ db, table, format })}`,
  importSql: (e: SqlEngine, db: string, text: string) => call(ws, `/${e}/import`, { method: 'POST', body: { db, format: 'sql', text } }),
  importCsv: (e: SqlEngine, db: string, table: string, text: string, skipAuto: boolean) => call<{ inserted: number; skippedColumns: string[] }>(ws, `/${e}/import`, { method: 'POST', body: { db, format: 'csv', table, text, skipAuto } }),
  mock: (e: EngineId, db: string, table: string, count: number) => call<{ inserted: number }>(ws, `/${e}/mock`, { method: 'POST', body: { db, table, collection: table, count } }),
  sample: (e: EngineId, db: string | number, datasets?: string[]) => call<{ created: unknown[] }>(ws, `/${e}/sample`, { method: 'POST', body: { db, datasets } }),

  mongoSchema: () => call<MongoSchema>(ws, '/mongo/schema'),
  mongoFind: (o: { db: string; collection: string; filter?: string; sort?: string; projection?: string; limit: number; skip: number }) =>
    call<{ documents: Record<string, unknown>[]; total: number; limit: number; skip: number }>(ws, '/mongo/find', { body: o }),
  mongoInsert: (db: string, collection: string, document: string) => call<{ inserted: number }>(ws, '/mongo/docs', { method: 'POST', body: { db, collection, document } }),
  mongoReplace: (db: string, collection: string, id: unknown, document: string) => call(ws, '/mongo/docs', { method: 'PUT', body: { db, collection, id, document } }),
  mongoDelete: (db: string, collection: string, ids: unknown[]) => call<{ deleted: number }>(ws, '/mongo/docs', { method: 'DELETE', body: { db, collection, ids } }),
  mongoCreateCollection: (db: string, collection: string) => call(ws, '/mongo/collections', { method: 'POST', body: { db, collection } }),
  mongoDropCollection: (db: string, collection: string) => call(ws, '/mongo/collections', { method: 'DELETE', body: { db, collection, confirm: collection } }),
  mongoCreateIndex: (db: string, collection: string, keys: string, unique: boolean) => call(ws, '/mongo/indexes', { method: 'POST', body: { db, collection, keys, unique } }),
  mongoDropIndex: (db: string, collection: string, name: string) => call(ws, '/mongo/indexes', { method: 'DELETE', body: { db, collection, name } }),
  mongoCommand: (db: string, command: string) => call<{ reply: unknown }>(ws, '/mongo/command', { body: { db, command } }),
  mongoExportUrl: (db: string, collection: string) => `/api/ws/${encodeURIComponent(ws)}/db/mongo/export${q({ db, collection })}`,
  mongoImport: (db: string, collection: string, text: string) => call<{ inserted: number }>(ws, '/mongo/import', { body: { db, collection, text } }),

  redisKeys: (db: number, pattern: string, type: string, cursor?: string) => call<{ keys: RedisKey[]; cursor: string; done: boolean; dbsize: number }>(ws, `/redis/keys${q({ db, pattern, type, cursor })}`),
  redisGet: (db: number, key: string) => call<RedisValue>(ws, `/redis/key${q({ db, key })}`),
  redisSet: (db: number, body: { key: string; type: string; value: unknown; ttlSeconds?: number | null; create?: boolean }) => call(ws, '/redis/key', { method: 'PUT', body: { db, ...body } }),
  redisTtl: (db: number, key: string, seconds: number | null) => call(ws, '/redis/ttl', { body: { db, key, seconds } }),
  redisRename: (db: number, key: string, to: string) => call(ws, '/redis/rename', { body: { db, key, to } }),
  redisDelete: (db: number, keys: string[]) => call<{ deleted: number }>(ws, '/redis/key', { method: 'DELETE', body: { db, keys } }),
  redisCommand: (db: number, command: string) => call<{ reply: unknown; ms: number }>(ws, '/redis/command', { body: { db, command } }),
});
export type DbApi = ReturnType<typeof dbApi>;

/** Downloads a file from an export URL (keeps the session cookie, shows errors as text). */
export async function download(url: string) {
  const ws = /^\/api\/ws\/([^/]+)\//.exec(url)?.[1];
  const res = await fetch(url, { headers: { 'x-workspace-token': (ws && workspaceToken(decodeURIComponent(ws))) || '' } });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.message ?? `Export failed (${res.status}).`);
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'export';
  saveBlob(await res.blob(), name);
}

export function saveBlob(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export const formatBytes = (n: number | null | undefined) =>
  n === null || n === undefined ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;

/** Query history per workspace and engine, newest first. */
export function history(ws: string, engine: EngineId) {
  const key = `rv-db-history-${ws}-${engine}`;
  return {
    list: () => load<{ sql: string; at: number; db: string }[]>(key) ?? [],
    add(sql: string, db: string) {
      const list = (load<{ sql: string; at: number; db: string }[]>(key) ?? []).filter(h => h.sql !== sql);
      save(key, JSON.stringify([{ sql, at: Date.now(), db }, ...list].slice(0, 50)));
    },
    clear: () => save(key, null),
  };
}
