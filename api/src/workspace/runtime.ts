import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const writeFileFs = writeFile;
// Paths from the databases module are fixed names (.runverse/env.sh, .env, database/*.sqlite).
const safeRel = (p: string, allowEmpty = false) => {
  const r = p.replace(/^\/+/, '');
  if ((!r && !allowEmpty) || r.split('/').some(x => x === '..' || x === '.')) throw new Error('That path is outside the workspace.');
  return r;
};
import { db, listExpiredWorkspaces } from '../db.js';
import { call, docker, DockerError } from './docker.js';
import {
  NET_COUNT, SERVICES, WS, bridgeName, containerName, networkName, previewOrigins, previewUrl, subnet,
} from './config.js';
import { templateFile } from './templates.js';
import { deleteDbs, setWorkspaceFiles, startDbs, stopDbs } from '../db/index.js';
import { execInput } from './docker.js';

db.exec(`CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  template TEXT NOT NULL,
  net INTEGER NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
)`);
const insertWs = db.prepare('INSERT INTO workspaces (id, template, net, created_at) VALUES (?, ?, ?, ?)');
const selectWs = db.prepare('SELECT id, template, net FROM workspaces WHERE id = ?');
const updateNet = db.prepare('UPDATE workspaces SET net = ? WHERE id = ?');
const deleteWs = db.prepare('DELETE FROM workspaces WHERE id = ?');
const deleteLink = db.prepare('DELETE FROM snippets WHERE id = ?');

export interface WorkspaceRow { id: string; template: string; net: number }
export const getWorkspace = (id: string) => selectWs.get(id) as WorkspaceRow | undefined;

export class BusyError extends Error {}

export const dir = (id: string) => join(WS.root, 'ws', id);
export const projectDir = (id: string) => join(dir(id), 'project');
const hostDir = (id: string) => `${WS.hostRoot}/ws/${id}`;

// ---- Activity: a workspace nobody used for WS_IDLE_MINUTES is stopped (its files stay). ----
const lastActive = new Map<string, number>();
export const touch = (id: string) => { lastActive.set(id, Date.now()); };

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve() : reject(new Error(`${cmd} failed (${code}): ${err.slice(-500)}`))));
  });
}

/** Runs the root helper (XFS project quotas): no network, only the workspace storage mounted. */
async function helper(cmd: string[]) {
  const c = await call<{ Id: string }>('POST', '/containers/create', {
    Image: WS.helperImage, Cmd: cmd, Labels: { 'runverse.ws.instance': WS.instance, 'runverse.ws.role': 'helper' },
    HostConfig: { Privileged: true, NetworkMode: 'none', AutoRemove: false, Binds: [`${WS.hostRoot}:/ws`] },
  });
  try {
    await call('POST', `/containers/${c.Id}/start`);
    const r = await call<{ StatusCode: number }>('POST', `/containers/${c.Id}/wait`, undefined, [200], 60_000);
    if (r.StatusCode !== 0) {
      const logs = await docker('GET', `/containers/${c.Id}/logs?stdout=1&stderr=1`);
      throw new Error(`quota helper failed: ${String(logs.data).replace(/[^\x20-\x7e\n]/g, '').slice(-300)}`);
    }
  } finally {
    await docker('DELETE', `/containers/${c.Id}?force=1`);
  }
}

async function setQuota(id: string, net: number) {
  const project = 100_000 + net;
  await helper(['xfs_quota', '-x',
    '-c', `project -s -p /ws/ws/${id} ${project}`,
    '-c', `limit -p bhard=${WS.diskMb}m ihard=${WS.inodes} ${project}`, '/ws']);
}

const freeNet = () => {
  for (let i = 0; i < 50; i++) {
    const n = Math.floor(Math.random() * NET_COUNT);
    if (!db.prepare('SELECT 1 FROM workspaces WHERE net = ?').get(n)) return n;
  }
  throw new Error('No free network range for a new workspace.');
};

/**
 * Makes the workspace folder (with its disk quota) and fills it from a template or another workspace.
 * The link (id, token, expiry) is created by the caller; this just needs its id.
 */
export async function createFiles(id: string, template: string, from?: string) {
  const net = freeNet();
  insertWs.run(id, template, net, Date.now());
  try {
    await mkdir(dir(id), { recursive: true });
    await setQuota(id, net);
    await ensureNetwork(getWorkspace(id)!);
    if (from) {
      // A copy of another workspace: everything, dependencies included.
      await run('cp', ['-a', join(dir(from), 'project'), join(dir(id), 'project')]);
      await mkdir(join(dir(id), 'home'), { recursive: true });
    } else {
      await mkdir(projectDir(id), { recursive: true });
      await mkdir(join(dir(id), 'home'), { recursive: true });
      await run('tar', ['-xzf', templateFile(template), '-C', projectDir(id)]);
    }
  } catch (e) {
    await removeFiles(id).catch(() => {});
    await docker('DELETE', `/networks/${networkName(id)}`).catch(() => {});
    deleteWs.run(id);
    throw e;
  }
}

async function removeFiles(id: string) {
  // Files a program made read-only must still go.
  await run('chmod', ['-R', 'u+rwX', dir(id)]).catch(() => {});
  await rm(dir(id), { recursive: true, force: true });
}

// ---- Containers ----
const inspect = async (id: string) => {
  const r = await docker('GET', `/containers/${containerName(id)}/json`);
  return r.status === 200 ? r.data as { State: { Running: boolean; Status: string }; Id: string } : null;
};

export async function isRunning(id: string) {
  return !!(await inspect(id))?.State.Running;
}

/** Workspaces of this install whose container is running. */
export async function running(): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`runverse.ws.instance=${WS.instance}`, 'runverse.ws.role=workspace'] }));
  const list = await call<{ Labels: Record<string, string> }[]>('GET', `/containers/json?filters=${filters}`);
  return list.map(c => c.Labels['runverse.ws']).filter(Boolean);
}

async function ensureNetwork(ws: WorkspaceRow) {
  const name = networkName(ws.id);
  const r = await docker('GET', `/networks/${name}`);
  if (r.status === 200) return;
  for (let attempt = 0; attempt < 5; attempt++) {
    const s = subnet(ws.net);
    const res = await docker('POST', '/networks/create', {
      Name: name, Driver: 'bridge', EnableIPv6: false,
      Options: { 'com.docker.network.bridge.name': bridgeName(ws.id) },
      // Fixed addresses are .2 (workspace), .3 (API), .10-.13 (databases); anything else gets .4-.7.
      IPAM: { Config: [{ Subnet: s.cidr, Gateway: s.gateway, IPRange: `${s.ip(4)}/30` }] },
      Labels: { 'runverse.ws': ws.id, 'runverse.ws.instance': WS.instance },
    });
    if (res.status === 201) return;
    // Another install on this host took that range: pick another one.
    if (/overlap/i.test(String(res.data?.message))) { ws.net = freeNet(); updateNet.run(ws.net, ws.id); continue; }
    throw new DockerError(res.status, `network: ${res.data?.message}`);
  }
  throw new Error('Could not create the workspace network.');
}

async function createContainer(ws: WorkspaceRow) {
  const s = subnet(ws.net);
  const host = hostDir(ws.id);
  await call('POST', `/containers/create?name=${containerName(ws.id)}`, {
    Image: WS.image,
    User: '1000:1000',
    Hostname: 'workspace',
    WorkingDir: '/workspace',
    Env: [
      `RUNVERSE_WORKSPACE=${ws.id}`,
      `RUNVERSE_PREVIEW_URL=${previewUrl(ws.id, 0).replace(/-0\./, '-{port}.')}`,
      `RUNVERSE_PREVIEW_ORIGINS=${previewOrigins()}`,
      // Vite (6+) refuses hosts it doesn't know; this adds the preview addresses.
      `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.${new URL(previewUrl(ws.id, 1)).hostname.split('.').slice(1).join('.')}`,
    ],
    Labels: { 'runverse.ws': ws.id, 'runverse.ws.instance': WS.instance, 'runverse.ws.role': 'workspace' },
    StopTimeout: 3,
    HostConfig: {
      Runtime: WS.runtime,
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Memory: WS.memoryMb * 1024 * 1024,
      MemorySwap: WS.memoryMb * 1024 * 1024,
      NanoCpus: Math.round(WS.cpus * 1e9),
      // gVisor runs the sandbox's own threads under this limit; RLIMIT_NPROC caps the user's processes.
      PidsLimit: 8192,
      Ulimits: [{ Name: 'nproc', Soft: WS.processes, Hard: WS.processes }, { Name: 'nofile', Soft: 65536, Hard: 65536 }],
      Tmpfs: { '/tmp': `rw,exec,nosuid,nodev,size=${WS.tmpMb}m` },
      Binds: [
        `${host}/project:/workspace`,
        `${host}/home:/home/rv`,
        `${WS.hostRoot}/resolv.conf:/etc/resolv.conf:ro`,
      ],
      ExtraHosts: Object.entries(SERVICES).map(([name, n]) => `${name}:${s.ip(n)}`),
      NetworkMode: networkName(ws.id),
      LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
      RestartPolicy: { Name: 'no' },
    },
    NetworkingConfig: { EndpointsConfig: { [networkName(ws.id)]: { IPAMConfig: { IPv4Address: s.workspace } } } },
  });
}

/** The API joins the workspace network as .3 so it can reach the preview relay; workspaces can't reach the API (it listens on its own network only). */
async function connectApi(ws: WorkspaceRow) {
  const r = await docker('POST', `/networks/${networkName(ws.id)}/connect`, {
    Container: WS.apiContainer, EndpointConfig: { IPAMConfig: { IPv4Address: subnet(ws.net).api } },
  });
  if (r.status !== 200 && !/already exists|already attached|is already/i.test(String(r.data?.message))) {
    throw new DockerError(r.status, `connect: ${r.data?.message}`);
  }
}

const starting = new Map<string, Promise<void>>();
/** Called when a workspace stops (its shells end). */
export const onStop: ((id: string) => void)[] = [];
/** Called when a workspace's container has just started (not when it was already running). */
export const onStart: ((id: string, template: string) => void)[] = [];

/** Starts the workspace container (creating its network and container the first time). */
export function start(id: string): Promise<void> {
  let p = starting.get(id);
  if (!p) {
    p = (async () => {
      const ws = getWorkspace(id);
      if (!ws) throw new Error('This workspace does not exist.');
      const state = await inspect(id);
      if (state?.State.Running) { await connectApi(ws); touch(id); return; }
      const busy = await running();
      if (busy.length >= WS.maxRunning) throw new BusyError(`All ${WS.maxRunning} workspace slots are in use right now. Try again in a few minutes.`);
      await ensureNetwork(ws);
      if (!state) await createContainer(ws);
      await call('POST', `/containers/${containerName(id)}/start`, undefined, [204, 304]);
      await connectApi(ws);
      touch(id);
      void startDbs(id).catch(() => {}); // the panel shows their progress
      onStart.forEach(fn => fn(id, ws.template));
    })().finally(() => starting.delete(id));
    starting.set(id, p);
  }
  return p;
}

export async function stop(id: string) {
  lastActive.delete(id);
  onStop.forEach(fn => fn(id));
  await docker('POST', `/containers/${containerName(id)}/stop?t=3`, undefined, 30_000);
  await stopDbs(id).catch(() => {});
  await docker('POST', `/networks/${networkName(id)}/disconnect`, { Container: WS.apiContainer, Force: true });
}

/** Stop, then start: the way out of a stuck workspace (a fork bomb, a runaway process). */
export async function restart(id: string) {
  await docker('POST', `/containers/${containerName(id)}/kill`);
  await stop(id);
  await start(id);
}

/** Deletes everything: containers (the workspace and any sidecars), network, files and the link. */
export async function destroy(id: string) {
  lastActive.delete(id);
  await deleteDbs(id).catch(() => {});
  const filters = encodeURIComponent(JSON.stringify({ label: [`runverse.ws=${id}`] }));
  const list = await call<{ Id: string }[]>('GET', `/containers/json?all=1&filters=${filters}`);
  for (const c of list) await docker('DELETE', `/containers/${c.Id}?force=1&v=1`);
  await docker('POST', `/networks/${networkName(id)}/disconnect`, { Container: WS.apiContainer, Force: true });
  await docker('DELETE', `/networks/${networkName(id)}`);
  await removeFiles(id);
  deleteWs.run(id);
  deleteLink.run(id);
}

/** For the databases module: the workspace network exists and the API is on it. */
export async function workspaceNetwork(id: string) {
  const ws = getWorkspace(id);
  if (!ws) throw new Error('This workspace does not exist.');
  await ensureNetwork(ws);
  await connectApi(ws);
}

/** Fixed address of a database sidecar (mariadb, postgres, mongo, redis) on its workspace network. */
export function serviceIp(id: string, host: string): string | undefined {
  const ws = getWorkspace(id);
  return ws && SERVICES[host] !== undefined ? subnet(ws.net).ip(SERVICES[host]) : undefined;
}

/** The workspace's address for the preview relay. */
export const relayAddress = (id: string) => {
  const ws = getWorkspace(id);
  return ws ? subnet(ws.net).workspace : null;
};

/** Returns the IP the API should listen on: its address on its own network, never a workspace network. */
export async function bindAddress(): Promise<string> {
  if (!WS.enabled) return '0.0.0.0';
  try {
    return (await lookup(process.env.API_SERVICE_NAME ?? 'api', { family: 4 })).address;
  } catch {
    return '0.0.0.0';
  }
}

export async function initWorkspaces(log: { info: (m: string) => void; error: (m: unknown) => void }) {
  if (!WS.enabled) return;
  // The databases module reads and writes .runverse/env.sh, .env and SQLite files through us: straight
  // from disk when the workspace sleeps, through the container while it runs (so file watchers see it).
  setWorkspaceFiles({
    read: async (id, path) => readFile(join(projectDir(id), safeRel(path))).catch(() => null),
    write: async (id, path, data, mode = 0o644) => {
      const rel = safeRel(path);
      if (await isRunning(id)) {
        const r = await execInput(containerName(id), ['sh', '-c', 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1" && chmod "$2" "$1"', 'sh', `/workspace/${rel}`, mode.toString(8)], data);
        if (r.code !== 0) throw new Error(r.output.trim() || 'Could not write the file.');
        return;
      }
      await mkdir(dirname(join(projectDir(id), rel)), { recursive: true });
      await writeFileFs(join(projectDir(id), rel), data, { mode });
    },
    list: async (id, d) => (await readdir(join(projectDir(id), safeRel(d, true)), { withFileTypes: true }).catch(() => []))
      .filter(e => e.isFile()).map(e => e.name),
    remove: async (id, path) => { await rm(join(projectDir(id), safeRel(path)), { force: true }); },
    localPath: (id, path) => join(projectDir(id), safeRel(path)),
  });
  await mkdir(join(WS.root, 'ws'), { recursive: true });
  await writeFile(join(WS.root, 'resolv.conf'), WS.dns.map(d => `nameserver ${d}`).join('\n') + '\noptions ndots:0 timeout:2\n');
  // Workspaces already running (the API restarted): give them a fresh idle period.
  for (const id of await running().catch(() => [] as string[])) {
    touch(id);
    const ws = getWorkspace(id);
    if (ws) await connectApi(ws).catch(e => log.error(e));
  }
  const reap = async () => {
    try {
      for (const id of await running()) {
        const at = lastActive.get(id);
        if (at === undefined) { touch(id); continue; }
        if (Date.now() - at > WS.idleMs) { log.info(`workspace ${id} idle, stopping`); await stop(id); }
      }
      for (const id of listExpiredWorkspaces()) { log.info(`workspace ${id} expired, deleting`); await destroy(id); }
    } catch (e) { log.error(e); }
  };
  setInterval(reap, 60_000).unref();
  log.info(`workspaces on: ${WS.instance}, runtime ${WS.runtime}, up to ${WS.maxRunning} running`);
}
