// Connections from the API to the sidecars, over the workspace network (container names resolve there).
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import mysql from 'mysql2';
import pg from 'pg';
import { MongoClient } from 'mongodb';
import { createClient } from 'redis';
import { containerName, DEFS, SQLITE_DIR, type EngineId } from './engines.js';
import { record } from './store.js';
import { DbError, fail } from './errors.js';
import { files } from './files.js';
import { reachable } from './manager.js';

export const QUERY_TIMEOUT_MS = Number(process.env.RV_DB_QUERY_TIMEOUT_MS ?? 15_000);

// Dates and big numbers stay as the database wrote them (no time-zone shifts, no precision loss).
for (const oid of [1082, 1083, 1114, 1184, 1266, 114, 3802, 1186]) pg.types.setTypeParser(oid, (v: string) => v);

function need(ws: string, engine: EngineId) {
  const r = record(ws, engine);
  if (!r) fail(`This workspace has no ${engine} database. Add it first.`, 404);
  return r!;
}

// ---- MariaDB ----
export async function mysqlConnection(ws: string, database?: string, opts: { multi?: boolean; timeoutMs?: number } = {}) {
  const r = need(ws, 'mariadb');
  await reachable(ws, 'mariadb');
  const conn = mysql.createConnection({
    host: containerName(ws, 'mariadb'), port: 3306, user: 'root', password: r.rootPassword, database: database || undefined,
    dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false, connectTimeout: 5000,
    multipleStatements: !!opts.multi, charset: 'utf8mb4_unicode_ci',
  });
  conn.on('error', () => {}); // a dropped connection is reported by the query that was running
  await new Promise<void>((resolve, reject) => conn.connect(err => (err ? reject(err) : resolve())));
  // Server-side limit for every statement of this connection (MariaDB counts seconds).
  await new Promise<void>((resolve, reject) => conn.query(`SET SESSION max_statement_time = ${Math.ceil((opts.timeoutMs ?? QUERY_TIMEOUT_MS) / 1000)}`, err => (err ? reject(err) : resolve())));
  return conn;
}

// ---- PostgreSQL ----
export async function pgClient(ws: string, database = 'app', opts: { timeoutMs?: number } = {}) {
  const r = need(ws, 'postgres');
  await reachable(ws, 'postgres');
  const client = new pg.Client({
    host: containerName(ws, 'postgres'), port: 5432, user: 'app', password: r.password, database,
    connectionTimeoutMillis: 5000, statement_timeout: opts.timeoutMs ?? QUERY_TIMEOUT_MS, application_name: 'runverse-panel',
  });
  client.on('error', () => {}); // a dropped connection is reported by the query that was running
  await client.connect();
  return client;
}

// ---- SQLite: a file in /workspace/database ----
const SQLITE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,80}\.(sqlite|sqlite3|db)$/;

export async function sqliteFiles(ws: string) {
  return (await files().list(ws, SQLITE_DIR)).filter(n => SQLITE_NAME.test(n)).sort();
}

/**
 * Opens a workspace SQLite file. Without direct access to the folder, the file is copied in, used,
 * and copied back when something changed (save()).
 */
export async function sqliteOpen(ws: string, name = 'database.sqlite') {
  need(ws, 'sqlite');
  if (!SQLITE_NAME.test(name)) fail('SQLite files must end in .sqlite, .sqlite3 or .db.');
  const rel = `${SQLITE_DIR}/${name}`;
  const local = files().localPath?.(ws, rel);
  if (local) {
    const db = new DatabaseSync(local, { timeout: 5000 } as never);
    return { db, save: async () => {}, close: async () => db.close() };
  }
  const data = await files().read(ws, rel);
  if (data === null) fail(`${rel} does not exist.`, 404);
  const dir = join(tmpdir(), 'rv-sqlite', ws);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2)}-${name}`);
  await writeFile(path, data!);
  const db = new DatabaseSync(path);
  let closed = false;
  return {
    db,
    save: async () => {
      // Fold any WAL back into the main file first.
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* not in WAL mode */ }
      await files().write(ws, rel, await readFile(path));
    },
    close: async () => { if (closed) return; closed = true; db.close(); await rm(path, { force: true }); await rm(`${path}-wal`, { force: true }); await rm(`${path}-shm`, { force: true }); },
  };
}

// ---- MongoDB and Redis keep a small client per workspace, closed when idle ----
interface Cached<T> { client: T; timer: NodeJS.Timeout; close: () => Promise<void> }
const cache = new Map<string, Cached<unknown>>();
const IDLE_MS = 120_000;

async function cached<T>(key: string, make: () => Promise<{ client: T; close: () => Promise<void> }>): Promise<T> {
  const hit = cache.get(key) as Cached<T> | undefined;
  if (hit) { hit.timer.refresh(); return hit.client; }
  const made = await make();
  const timer = setTimeout(() => { cache.delete(key); made.close().catch(() => {}); }, IDLE_MS);
  timer.unref();
  cache.set(key, { ...made, timer });
  return made.client;
}

export async function mongoClient(ws: string) {
  const r = need(ws, 'mongo');
  await reachable(ws, 'mongo');
  return cached(`${ws}/mongo`, async () => {
    const client = new MongoClient(`mongodb://app:${r.password}@${containerName(ws, 'mongo')}:27017/?authSource=admin`, {
      serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000, maxPoolSize: 3, directConnection: true,
    });
    await client.connect();
    return { client, close: () => client.close() };
  });
}

export async function redisClient(ws: string, db = 0) {
  const r = need(ws, 'redis');
  await reachable(ws, 'redis');
  if (!Number.isInteger(db) || db < 0 || db > 15) fail('Redis databases are numbered 0 to 15.');
  return cached(`${ws}/redis/${db}`, async () => {
    const client = createClient({
      socket: { host: containerName(ws, 'redis'), port: 6379, connectTimeout: 5000, reconnectStrategy: false },
      password: r.password, database: db,
    });
    client.on('error', () => {});
    await client.connect();
    return { client, close: async () => { await client.close().catch(() => client.destroy()); } };
  });
}

export async function closeClients(ws: string, engine?: EngineId) {
  for (const [key, c] of cache) {
    if (key.startsWith(`${ws}/`) && (!engine || key.startsWith(`${ws}/${engine}`))) {
      clearTimeout(c.timer);
      cache.delete(key);
      await c.close().catch(() => {});
    }
  }
}

/** Is the engine answering? Used for the status dot. */
export async function ping(ws: string, engine: EngineId): Promise<boolean> {
  try {
    if (engine === 'mariadb') {
      const c = await mysqlConnection(ws);
      c.destroy();
    } else if (engine === 'postgres') {
      const c = await pgClient(ws);
      await c.end();
    } else if (engine === 'mongo') {
      await (await mongoClient(ws)).db('admin').command({ ping: 1 });
    } else if (engine === 'redis') {
      await (await redisClient(ws)).ping();
    }
    return true;
  } catch {
    if (engine === 'mongo' || engine === 'redis') await closeClients(ws, engine);
    return false;
  }
}

/** A promise that gives up after ms (the work keeps going, but the person gets an answer). */
export function withTimeout<T>(p: Promise<T>, ms = QUERY_TIMEOUT_MS, what = 'The query'): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<never>((_, reject) => { t = setTimeout(() => reject(new DbError(`${what} took longer than ${Math.round(ms / 1000)} s and was stopped.`, 408)), ms); }),
  ]);
}

export { DEFS };
