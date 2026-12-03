// Databases inside each workspace: sidecar containers on the workspace network, plus SQLite files.
//
// For the workspaces module:
//  - register the routes:            await app.register(dbRoutes)
//  - when a workspace opens:          await startDbs(id)
//  - from the idle reaper:            await stopDbs(id)
//  - when a workspace is deleted:     await deleteDbs(id)
//  - to give it your file access:     setWorkspaceFiles({ read, write, list, remove, localPath? })
export { dbRoutes } from './routes.js';
export { startDbs, stopDbs, reconnectRunning, ensureNetwork } from './manager.js';
export { setWorkspaceFiles, type WorkspaceFiles } from './files.js';
import * as disk from './disk.js';
import * as docker from './docker.js';
import { closeClients } from './clients.js';
import { forget } from './manager.js';
import { allWorkspaces, records, removeAllRecords } from './store.js';

/**
 * Removes every database of a workspace and its data (the workspace is being deleted): its sidecars, their
 * disk images and mounts (or volumes) and its records. Safe to call again: it also removes what an earlier,
 * interrupted attempt left. Returns what it removed; throws if something could not be removed.
 */
export async function deleteDbs(id: string): Promise<string[]> {
  const removed: string[] = [];
  await closeClients(id).catch(() => {});
  // No need to update the workspace's connection files (.env, env.sh) or SQLite file: its files are deleted too.
  for (const r of records(id)) removed.push(`database ${r.engine}`);
  for (const c of await docker.list([`runverse.workspace=${id}`, 'runverse.db=1'])) {
    const name = c.Names[0]?.replace(/^\//, '');
    if (name) { await docker.remove(name); removed.push(`container ${name}`); }
  }
  removed.push(...await disk.destroyWorkspace(id));
  removeAllRecords(id);
  forget(id);
  return removed;
}

/**
 * Startup sweep: database sidecars, disks and records of workspaces that no longer exist.
 * `exists` says whether a workspace id is still one of ours; `ours` whether a sidecar (labels, workspace id)
 * belongs to this install.
 */
export async function sweepDbs(exists: (id: string) => boolean, ours: (labels: Record<string, string>, ws: string) => boolean): Promise<string[]> {
  const removed: string[] = [];
  const dead = new Set<string>();
  const anyContainer = new Set<string>(); // workspaces with a sidecar, of any install sharing this Docker
  for (const c of await docker.list(['runverse.db=1'])) {
    const ws = c.Labels['runverse.workspace'];
    if (!ws) continue;
    anyContainer.add(ws);
    if (ours(c.Labels, ws) && !exists(ws)) dead.add(ws);
  }
  for (const ws of allWorkspaces()) if (!exists(ws)) dead.add(ws);
  // Disks without a sidecar (of any install) and without a workspace: left by an interrupted delete.
  for (const ws of await disk.workspacesWithDisks()) if (!exists(ws) && !anyContainer.has(ws)) dead.add(ws);
  for (const ws of dead) {
    removed.push(...(await deleteDbs(ws)).map(x => `${ws}: ${x}`));
  }
  return removed;
}
