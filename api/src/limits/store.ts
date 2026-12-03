import { db } from '../db.js';
import { inCidr, type Visitor } from './identity.js';

// Who created each workspace, bans and abuse flags. In the same SQLite file as links and workspaces.
db.exec(`CREATE TABLE IF NOT EXISTS ws_owners (
  ws TEXT PRIMARY KEY,
  ip TEXT NOT NULL,
  ip_key TEXT NOT NULL,
  browser TEXT,
  created_at INTEGER NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS ws_owners_ip_key ON ws_owners (ip_key)');
db.exec('CREATE INDEX IF NOT EXISTS ws_owners_browser ON ws_owners (browser)');
db.exec(`CREATE TABLE IF NOT EXISTS bans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('ip', 'browser')),
  value TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS ws_flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ws TEXT NOT NULL,
  ip_key TEXT,
  browser TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS ws_flags_ws ON ws_flags (ws)');

export interface Owner { ws: string; ip: string; ip_key: string; browser: string | null; created_at: number }
export interface Ban { id: number; kind: 'ip' | 'browser'; value: string; reason: string; created_at: number; expires_at: number | null }
export interface Flag { id: number; ws: string; ip_key: string | null; browser: string | null; reason: string; created_at: number }

const insertOwner = db.prepare('INSERT OR REPLACE INTO ws_owners (ws, ip, ip_key, browser, created_at) VALUES (?, ?, ?, ?, ?)');
const selectOwner = db.prepare('SELECT * FROM ws_owners WHERE ws = ?');
// Only workspaces that still exist count (a deleted or expired one frees its place).
const countOwned = db.prepare(`SELECT COUNT(*) AS n FROM ws_owners o JOIN workspaces w ON w.id = o.ws
  WHERE o.ip_key = ? OR (? IS NOT NULL AND o.browser = ?)`);
const activeBans = db.prepare('SELECT * FROM bans WHERE expires_at IS NULL OR expires_at > ? ORDER BY id');
const insertBan = db.prepare('INSERT INTO bans (kind, value, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?)');
const deleteBan = db.prepare('DELETE FROM bans WHERE id = ? OR (kind = ? AND value = ?)');
const insertFlag = db.prepare('INSERT INTO ws_flags (ws, ip_key, browser, reason, created_at) VALUES (?, ?, ?, ?, ?)');
const lastFlag = db.prepare('SELECT * FROM ws_flags WHERE ws = ? ORDER BY id DESC LIMIT 1');
const flagsSince = db.prepare('SELECT COUNT(*) AS n FROM ws_flags WHERE (ip_key = ? OR (? IS NOT NULL AND browser = ?)) AND created_at > ?');
const recentFlags = db.prepare('SELECT * FROM ws_flags ORDER BY id DESC LIMIT ?');
const deleteOwner = db.prepare('DELETE FROM ws_owners WHERE ws NOT IN (SELECT id FROM workspaces)');

export const recordOwner = (ws: string, v: Visitor) => insertOwner.run(ws, v.ip, v.key, v.browser, Date.now());
export const ownerOf = (ws: string) => selectOwner.get(ws) as Owner | undefined;
export const ownedCount = (v: Visitor) => Number((countOwned.get(v.key, v.browser, v.browser) as { n: number }).n);
export const forgetDeleted = () => Number(deleteOwner.run().changes);

export const listBans = () => activeBans.all(Date.now()) as unknown as Ban[];
/** The ban that applies to this visitor, if any (an IP, an IPv6 /64, a CIDR range, or the browser id). */
export function banFor(v: Pick<Visitor, 'ip' | 'key' | 'browser'>): Ban | undefined {
  return listBans().find(b => (b.kind === 'browser' ? !!v.browser && b.value === v.browser : b.value === v.key || inCidr(v.ip, b.value)));
}
export function addBan(kind: 'ip' | 'browser', value: string, reason: string, hours?: number) {
  const now = Date.now();
  insertBan.run(kind, value, reason, now, hours ? now + hours * 3_600_000 : null);
}
export const removeBan = (idOrValue: string, kind: 'ip' | 'browser' = 'ip') =>
  Number(deleteBan.run(/^\d+$/.test(idOrValue) ? Number(idOrValue) : -1, kind, idOrValue).changes);

export function addFlag(ws: string, reason: string) {
  const o = ownerOf(ws);
  insertFlag.run(ws, o?.ip_key ?? null, o?.browser ?? null, reason, Date.now());
  return o;
}
export const lastFlagOf = (ws: string) => lastFlag.get(ws) as Flag | undefined;
export const flagCountSince = (ipKey: string, browser: string | null, since: number) =>
  Number((flagsSince.get(ipKey, browser, browser, since) as { n: number }).n);
export const listFlags = (limit = 50) => recentFlags.all(limit) as unknown as Flag[];
