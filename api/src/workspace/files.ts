import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, realpath, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { Zip, ZipDeflate } from 'fflate';
import type { Writable } from 'node:stream';
import { projectDir } from './runtime.js';

// Every path from the browser is relative to the project folder (/workspace in the container).
// The API reads the files straight from disk, so a workspace must never be able to point it
// elsewhere: names are checked, symlinks are not followed out of the project, and every file that
// is opened is checked again through /proc/self/fd (what was really opened, after any race).

export class FsError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export const MAX_READ = 5 * 1024 * 1024; // the editor opens files up to 5 MB
export const MAX_ENTRIES = 3000; // per folder listing
/** Folders that are big and generated: listed only when opened, skipped by "download as zip". */
export const HEAVY = new Set(['node_modules', 'vendor', '.venv', 'venv', '__pycache__', '.git', '.next', 'dist', 'build', '.cache', 'target', '.svelte-kit', '.nuxt']);
const ZIP_SKIP = new Set(['node_modules', 'vendor', '.venv', 'venv', '__pycache__', '.next', '.cache', '.svelte-kit', '.nuxt']);

export function clean(path: string | undefined): string {
  const p = (path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!p) return '';
  if (p.length > 1024 || p.includes('\0')) throw new FsError(400, 'Invalid path.');
  const parts = p.split('/');
  if (parts.some(s => s === '' || s === '.' || s === '..' || s.length > 255)) throw new FsError(400, 'Invalid path.');
  return parts.join('/');
}

const inside = (root: string, real: string) => real === root || real.startsWith(root + sep);

/** Absolute path of `rel` in workspace `id`, with its parent folders resolved and checked. */
async function resolveParent(id: string, rel: string) {
  const root = await realpath(projectDir(id)).catch(() => { throw new FsError(404, 'This workspace has no files.'); });
  if (!rel) return { root, abs: root };
  const parent = await realpath(join(root, dirname(rel))).catch(() => { throw new FsError(404, 'Folder not found.'); });
  if (!inside(root, parent)) throw new FsError(403, 'That path leads outside the project.');
  return { root, abs: join(parent, rel.slice(rel.lastIndexOf('/') + 1)) };
}

/** The real path behind an open file handle, to check it after opening. */
async function checkFd(root: string, fd: number) {
  const real = await readlink(`/proc/self/fd/${fd}`);
  if (!inside(root, real)) throw new FsError(403, 'That path leads outside the project.');
}

export interface Entry { name: string; type: 'dir' | 'file' | 'link'; size?: number; heavy?: boolean }

export async function list(id: string, rel: string): Promise<{ entries: Entry[]; truncated: boolean }> {
  const { root, abs } = await resolveParent(id, rel);
  const real = await realpath(abs).catch(() => { throw new FsError(404, 'Folder not found.'); });
  if (!inside(root, real)) throw new FsError(403, 'That path leads outside the project.');
  const dirents = await readdir(real, { withFileTypes: true }).catch(() => { throw new FsError(404, 'Folder not found.'); });
  const truncated = dirents.length > MAX_ENTRIES;
  const entries: Entry[] = [];
  for (const d of dirents.slice(0, MAX_ENTRIES)) {
    if (d.isDirectory()) entries.push({ name: d.name, type: 'dir', ...(HEAVY.has(d.name) ? { heavy: true } : {}) });
    else if (d.isSymbolicLink()) {
      // A link to a folder inside the project behaves like a folder; anything else is shown but not followed.
      const target = await realpath(join(real, d.name)).catch(() => null);
      const st = target && inside(root, target) ? await stat(target).catch(() => null) : null;
      entries.push({ name: d.name, type: st?.isDirectory() ? 'dir' : st?.isFile() ? 'file' : 'link' });
    } else if (d.isFile()) entries.push({ name: d.name, type: 'file' });
  }
  entries.sort((a, b) => (a.type === 'dir') === (b.type === 'dir') ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1);
  return { entries, truncated };
}

export async function readFile(id: string, rel: string): Promise<{ content: Buffer; size: number; binary: boolean; mtime: number }> {
  if (!rel) throw new FsError(400, 'Pick a file.');
  const { root, abs } = await resolveParent(id, rel);
  const fh = await open(abs, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => { throw new FsError(404, 'File not found.'); });
  try {
    await checkFd(root, fh.fd);
    const st = await fh.stat();
    if (!st.isFile()) throw new FsError(400, 'That is not a file.');
    if (st.size > MAX_READ) throw new FsError(413, `This file is too big to open here (${Math.round(st.size / 1048576)} MB). Use the terminal.`);
    const content = await fh.readFile();
    const binary = content.subarray(0, 8000).includes(0);
    return { content, size: st.size, binary, mtime: st.mtimeMs };
  } finally {
    await fh.close();
  }
}

/** mkdir -p for the folders above `rel`, refusing to go through symlinks. */
async function ensureParents(id: string, rel: string) {
  const parts = rel.split('/').slice(0, -1);
  let cur = await realpath(projectDir(id)).catch(() => { throw new FsError(404, 'This workspace has no files.'); });
  for (const p of parts) {
    cur = join(cur, p);
    const st = await lstat(cur).catch(() => null);
    if (st?.isDirectory()) continue;
    if (st) throw new FsError(400, `“${p}” is not a folder.`);
    await mkdir(cur).catch(e => { if (e.code !== 'EEXIST') throw new FsError(400, 'Could not create the folder.'); });
  }
}

export async function writeFile(id: string, rel: string, data: Buffer): Promise<{ mtime: number }> {
  if (!rel) throw new FsError(400, 'Pick a file.');
  await ensureParents(id, rel);
  const { root, abs } = await resolveParent(id, rel);
  const existing = await lstat(abs).catch(() => null);
  if (existing && !existing.isFile()) throw new FsError(400, 'That is not a file.');
  const fh = await open(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644)
    .catch(e => { throw new FsError(e.code === 'EDQUOT' || e.code === 'ENOSPC' ? 507 : 400, e.code === 'EDQUOT' || e.code === 'ENOSPC' ? 'The workspace is full.' : 'Could not write that file.'); });
  try {
    await checkFd(root, fh.fd);
    await fh.truncate(0);
    await fh.write(data, 0, data.length, 0);
    return { mtime: (await fh.stat()).mtimeMs };
  } catch (e: any) {
    if (e instanceof FsError) throw e;
    throw new FsError(e.code === 'EDQUOT' || e.code === 'ENOSPC' ? 507 : 500, e.code === 'EDQUOT' || e.code === 'ENOSPC' ? 'The workspace is full.' : 'Could not write that file.');
  } finally {
    await fh.close();
  }
}

export async function makeDir(id: string, rel: string) {
  if (!rel) throw new FsError(400, 'Name the folder.');
  const { abs } = await resolveParent(id, rel);
  await mkdir(abs).catch(e => { throw new FsError(e.code === 'EEXIST' ? 409 : 400, e.code === 'EEXIST' ? 'That already exists.' : 'Could not create the folder.'); });
}

export async function move(id: string, from: string, to: string) {
  if (!from || !to) throw new FsError(400, 'Pick what to rename.');
  if (to === from || to.startsWith(from + '/')) throw new FsError(400, "A folder can't go inside itself.");
  const a = await resolveParent(id, from);
  const b = await resolveParent(id, to);
  if (await lstat(b.abs).catch(() => null)) throw new FsError(409, `“${to}” already exists.`);
  await rename(a.abs, b.abs).catch(() => { throw new FsError(400, 'Could not rename that.'); });
}

export async function remove(id: string, rel: string) {
  if (!rel) throw new FsError(400, "The project folder itself can't be deleted.");
  const { abs } = await resolveParent(id, rel);
  // rm never follows a symlink: a link is removed, not what it points to.
  await rm(abs, { recursive: true, force: true });
}

/** Streams a folder as a .zip (generated folders such as node_modules are left out). */
export async function zipTo(id: string, rel: string, out: Writable) {
  const { root, abs } = await resolveParent(id, rel);
  const real = await realpath(abs);
  if (!inside(root, real)) throw new FsError(403, 'That path leads outside the project.');
  const zip = new Zip((err, chunk, final) => {
    if (err) { out.destroy(err); return; }
    out.write(Buffer.from(chunk));
    if (final) out.end();
  });
  let total = 0;
  const walk = async (dir: string) => {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, d.name);
      const name = relative(real, full).split(sep).join('/');
      if (d.isDirectory()) { if (!ZIP_SKIP.has(d.name)) await walk(full); continue; }
      if (!d.isFile()) continue; // links are left out
      const st = await lstat(full);
      total += st.size;
      if (total > 500 * 1024 * 1024) throw new FsError(413, 'Too big to download as a zip (500 MB max).');
      const entry = new ZipDeflate(name, { level: 6 });
      entry.mtime = st.mtime;
      zip.add(entry);
      const fh = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      await checkFd(root, fh.fd).catch(async e => { await fh.close(); throw e; });
      await new Promise<void>((resolve, reject) => {
        const s = fh.createReadStream();
        s.on('data', c => entry.push(c as Buffer));
        s.on('end', () => { entry.push(new Uint8Array(0), true); resolve(); });
        s.on('error', reject);
      });
    }
  };
  await walk(real);
  zip.end();
}
