// Which engines each workspace has, with their generated passwords (API data folder, SQLite).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EngineId } from './engines.js';

export interface DbRecord { ws: string; engine: EngineId; password: string; rootPassword: string; diskMb: number; createdAt: number }

const dir = process.env.DATA_DIR ?? './data';
mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(join(dir, 'databases.db'));
db.exec(`CREATE TABLE IF NOT EXISTS workspace_dbs (
  ws TEXT NOT NULL,
  engine TEXT NOT NULL,
  password TEXT NOT NULL,
  root_password TEXT NOT NULL,
  disk_mb INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (ws, engine)
)`);

const row = (r: Record<string, unknown>): DbRecord => ({
  ws: r.ws as string, engine: r.engine as EngineId, password: r.password as string,
  rootPassword: r.root_password as string, diskMb: Number(r.disk_mb), createdAt: Number(r.created_at),
});

const ORDER = `CASE engine WHEN 'mariadb' THEN 1 WHEN 'postgres' THEN 2 WHEN 'mongo' THEN 3 WHEN 'redis' THEN 4 ELSE 5 END`;
const selectAll = db.prepare(`SELECT * FROM workspace_dbs WHERE ws = ? ORDER BY ${ORDER}`);
const selectOne = db.prepare('SELECT * FROM workspace_dbs WHERE ws = ? AND engine = ?');
const insert = db.prepare('INSERT INTO workspace_dbs (ws, engine, password, root_password, disk_mb, created_at) VALUES (?, ?, ?, ?, ?, ?)');
const del = db.prepare('DELETE FROM workspace_dbs WHERE ws = ? AND engine = ?');
const workspaces = db.prepare('SELECT DISTINCT ws FROM workspace_dbs');
const delAll = db.prepare('DELETE FROM workspace_dbs WHERE ws = ?');
const setDisk = db.prepare('UPDATE workspace_dbs SET disk_mb = ? WHERE ws = ? AND engine = ?');

export const records = (ws: string) => (selectAll.all(ws) as Record<string, unknown>[]).map(row);
export const record = (ws: string, engine: EngineId) => { const r = selectOne.get(ws, engine) as Record<string, unknown> | undefined; return r && row(r); };
export const addRecord = (r: DbRecord) => insert.run(r.ws, r.engine, r.password, r.rootPassword, r.diskMb, r.createdAt);
export const removeRecord = (ws: string, engine: EngineId) => del.run(ws, engine);
export const allWorkspaces = () => (workspaces.all() as { ws: string }[]).map(r => r.ws);
export const removeAllRecords = (ws: string) => Number(delAll.run(ws).changes);
export const setDiskMb = (ws: string, engine: EngineId, mb: number) => setDisk.run(mb, ws, engine);
