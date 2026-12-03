// Reading and writing files in a workspace's /workspace folder (env.sh, .env, SQLite databases).
//
// The workspace itself is owned by the workspaces module; this file only needs a way in. Two built-in ways:
//  - RV_WS_FILES_DIR set: /workspace of workspace <id> is the folder <RV_WS_FILES_DIR>/<id> as the API sees it.
//  - otherwise Docker's archive API: on the workspace container (RV_WS_CONTAINER, default rvw-<id>) when it
//    exists, else on a never-started holder container that mounts the workspace volume (RV_WS_VOLUME, default rvw-<id>).
// The workspaces module can plug in its own with setWorkspaceFiles().
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import * as docker from './docker.js';
import { pack, unpack } from './tar.js';
import { fail } from './errors.js';

export interface WorkspaceFiles {
  /** Contents of /workspace/<path>, or null when there is no such file. */
  read(id: string, path: string): Promise<Buffer | null>;
  /** Creates or replaces /workspace/<path> (parent folders are created). */
  write(id: string, path: string, data: Buffer, mode?: number): Promise<void>;
  /** File names directly inside /workspace/<dir> ([] when the folder does not exist). */
  list(id: string, dir: string): Promise<string[]>;
  remove(id: string, path: string): Promise<void>;
  /** Optional: a path the API can open directly (SQLite then works on the file in place). */
  localPath?(id: string, path: string): string;
}

const template = (t: string, id: string) => t.replaceAll('{id}', id);
const UID = Number(process.env.RV_WS_UID ?? 1000);
const GID = Number(process.env.RV_WS_GID ?? 1000);
const HOLDER_IMAGE = process.env.RV_DB_HELPER_IMAGE ?? 'alpine:3.20';

function safe(path: string) {
  const p = normalize(path).replace(/^\/+/, '');
  if (!p || p.startsWith('..') || p.includes('/../')) fail('That path is outside the workspace.');
  return p;
}

class DirFiles implements WorkspaceFiles {
  constructor(private root: string) {}
  private at(id: string, path: string) { return join(this.root, id, safe(path)); }
  localPath(id: string, path: string) { return this.at(id, path); }
  async read(id: string, path: string) {
    try { return await readFile(this.at(id, path)); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
  }
  async write(id: string, path: string, data: Buffer, mode = 0o644) {
    const file = this.at(id, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data, { mode });
  }
  async list(id: string, dir: string) {
    try { return (await readdir(this.at(id, dir), { withFileTypes: true })).filter(d => d.isFile()).map(d => d.name); } catch { return []; }
  }
  async remove(id: string, path: string) { await rm(this.at(id, path), { force: true }); }
}

class DockerFiles implements WorkspaceFiles {
  // Prefer the live workspace container; fall back to a holder that only mounts the volume.
  private async container(id: string): Promise<string> {
    const ws = template(process.env.RV_WS_CONTAINER ?? 'rvw-{id}', id);
    if (await docker.inspect(ws)) return ws;
    const holder = `rvw-${id}-files`;
    if (await docker.inspect(holder)) return holder;
    if (!(await docker.imageExists(HOLDER_IMAGE))) await docker.pull(HOLDER_IMAGE);
    await docker.createContainer(holder, {
      Image: HOLDER_IMAGE, Cmd: ['true'], Labels: { 'runverse.workspace': id, 'runverse.role': 'files' },
      HostConfig: { Mounts: [{ Type: 'volume', Source: template(process.env.RV_WS_VOLUME ?? 'rvw-{id}', id), Target: '/workspace' }], NetworkMode: 'none' },
    });
    return holder;
  }
  async read(id: string, path: string) {
    const tar = await docker.getArchive(await this.container(id), `/workspace/${safe(path)}`);
    if (!tar) return null;
    return unpack(tar).find(e => e.type === 'file')?.data ?? null;
  }
  async write(id: string, path: string, data: Buffer, mode = 0o644) {
    const p = safe(path);
    const parts = p.split('/');
    const dirs = parts.slice(0, -1).map((_, i) => ({ name: parts.slice(0, i + 1).join('/'), type: 'dir' as const, data: Buffer.alloc(0) }));
    await docker.putArchive(await this.container(id), '/workspace', pack([...dirs, { name: p, type: 'file', data, mode }], UID, GID));
  }
  async list(id: string, dir: string) {
    const d = safe(dir);
    const tar = await docker.getArchive(await this.container(id), `/workspace/${d}`);
    if (!tar) return [];
    const base = d.split('/').pop()!;
    return unpack(tar).filter(e => e.type === 'file' && e.name.split('/').length === 2 && e.name.startsWith(base + '/')).map(e => e.name.split('/')[1]);
  }
  async remove(id: string, path: string) {
    // The archive API cannot delete: a throwaway container with the volume does it.
    const p = safe(path);
    await docker.runOnce(`rvw-${id}-rm`, {
      Image: HOLDER_IMAGE, Cmd: ['rm', '-f', '--', `/workspace/${p}`], Labels: { 'runverse.workspace': id },
      HostConfig: { Mounts: [{ Type: 'volume', Source: template(process.env.RV_WS_VOLUME ?? 'rvw-{id}', id), Target: '/workspace' }], NetworkMode: 'none' },
    }, 30_000);
  }
}

let impl: WorkspaceFiles = process.env.RV_WS_FILES_DIR ? new DirFiles(process.env.RV_WS_FILES_DIR) : new DockerFiles();

/** For the workspaces module: use its own access to /workspace instead of the built-in one. */
export function setWorkspaceFiles(files: WorkspaceFiles) { impl = files; }
export const files = () => impl;

/** The holder container is only a way into the volume; drop it once the workspace container exists. */
export async function dropHolder(id: string) { await docker.remove(`rvw-${id}-files`).catch(() => {}); }
