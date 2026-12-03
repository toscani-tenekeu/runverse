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
import { removeEngine } from './manager.js';
import { records } from './store.js';

/** Removes every database of a workspace and its data (the workspace is being deleted). */
export async function deleteDbs(id: string) {
  for (const r of records(id)) await removeEngine(id, r.engine);
}
