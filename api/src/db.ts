import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { customAlphabet } from 'nanoid';

export interface Snippet {
  language: string;
  files: { name: string; content: string }[];
  folders?: string[];
  stdin: string;
}

const dir = process.env.DATA_DIR ?? './data';
mkdirSync(dir, { recursive: true });

export const db = new DatabaseSync(join(dir, 'runverse.db'));
db.exec(`CREATE TABLE IF NOT EXISTS snippets (
  id TEXT PRIMARY KEY,
  language TEXT NOT NULL,
  files TEXT NOT NULL,
  stdin TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
)`);

// Columns added after the first release. Links made before expiry existed get the 30-day maximum.
const columns = (db.prepare('PRAGMA table_info(snippets)').all() as { name: string }[]).map(c => c.name);
if (!columns.includes('folders')) db.exec(`ALTER TABLE snippets ADD COLUMN folders TEXT NOT NULL DEFAULT '[]'`);
if (!columns.includes('expires_at')) {
  db.exec('ALTER TABLE snippets ADD COLUMN expires_at INTEGER');
  db.prepare('UPDATE snippets SET expires_at = ? WHERE expires_at IS NULL').run(Date.now() + 30 * 86_400_000);
}
// Links made before deletion existed have no token, so only they can't be deleted early.
if (!columns.includes('delete_token')) db.exec('ALTER TABLE snippets ADD COLUMN delete_token TEXT');
// "workspace": a project workspace (files on disk, see workspace/), "snippet": files stored here.
if (!columns.includes('kind')) db.exec(`ALTER TABLE snippets ADD COLUMN kind TEXT NOT NULL DEFAULT 'snippet'`);
db.exec('CREATE INDEX IF NOT EXISTS snippets_expires_at ON snippets (expires_at)');

const insert = db.prepare('INSERT INTO snippets (id, language, files, folders, stdin, created_at, expires_at, delete_token, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
const selectToken = db.prepare('SELECT delete_token FROM snippets WHERE id = ?');
const remove = db.prepare('DELETE FROM snippets WHERE id = ?');
const select = db.prepare('SELECT language, files, folders, stdin, expires_at, kind FROM snippets WHERE id = ? AND expires_at > ?');
// Expired workspaces are deleted by the workspace reaper, which also removes their files.
const purge = db.prepare(`DELETE FROM snippets WHERE expires_at <= ? AND kind != 'workspace'`);

// No look-alike characters, so links are easy to read out loud.
const newId = customAlphabet('23456789abcdefghjkmnpqrstuvwxyz', 8);

export function saveSnippet(s: Snippet, ttlMs: number, kind: 'snippet' | 'workspace' = 'snippet'): { id: string; expiresAt: number; deleteToken: string } {
  const id = newId();
  const now = Date.now();
  const deleteToken = randomBytes(18).toString('base64url');
  insert.run(id, s.language, JSON.stringify(s.files), JSON.stringify(s.folders ?? []), s.stdin, now, now + ttlMs, deleteToken, kind);
  return { id, expiresAt: now + ttlMs, deleteToken };
}

export function getSnippet(id: string): (Snippet & { expiresAt: number; kind: string }) | undefined {
  const row = select.get(id, Date.now()) as
    { language: string; files: string; folders: string; stdin: string; expires_at: number; kind: string } | undefined;
  return row && {
    kind: row.kind,
    language: row.language,
    files: JSON.parse(row.files),
    folders: JSON.parse(row.folders),
    stdin: row.stdin,
    expiresAt: row.expires_at,
  };
}

export const purgeExpired = () => Number(purge.run(Date.now()).changes);

// The link's token: only the browser that created a link holds it. It allows deleting the link early,
// and for a project workspace it is the owner's key (edit files, run commands).
export function checkToken(id: string, token: string | undefined): boolean {
  if (!token) return false;
  const row = selectToken.get(id) as { delete_token: string | null } | undefined;
  if (!row?.delete_token) return false;
  const a = Buffer.from(row.delete_token);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function deleteSnippet(id: string, token: string): boolean {
  if (!checkToken(id, token)) return false;
  return Number(remove.run(id).changes) > 0;
}

const expiredWorkspaces = db.prepare(`SELECT id FROM snippets WHERE kind = 'workspace' AND expires_at <= ?`);
export const listExpiredWorkspaces = () => (expiredWorkspaces.all(Date.now()) as { id: string }[]).map(r => r.id);

const setExpiry = db.prepare('UPDATE snippets SET expires_at = ? WHERE id = ? AND expires_at > ?');
/** Moves a live link's expiry (extending a project workspace). False if the link is gone. */
export const setLinkExpiry = (id: string, expiresAt: number) => Number(setExpiry.run(expiresAt, id, Date.now()).changes) > 0;
