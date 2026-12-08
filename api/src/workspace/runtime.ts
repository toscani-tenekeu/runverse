import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const writeFileFs = writeFile;
// Paths from the databases module are fixed names (.runverse/env.sh, .env, database/*.sqlite).
const safeRel = (p: string, allowEmpty = false) => {
  const r = p.replace(/^\/+/, '');
  if ((!r && !allowEmpty) || r.split('/').some(x => x === '..' || x === '.')) throw new Error('That path is outside the workspace.');
  return r;
};
import { db } from '../db.js';
import { call, docker, DockerError } from './docker.js';
import {
  NET_COUNT, SERVICES, WS, bridgeName, containerName, networkName, owned, previewOrigins, previewUrl, subnet,
} from './config.js';
import { forgetNames, forgetOrphanNames } from './cookies.js';
import { templateFile } from './templates.js';
import { deleteDbs, setWorkspaceFiles, startDbs, stopDbs, sweepDbs } from '../db/index.js';
import { execInput } from './docker.js';
import { hosted } from '../hosted.js';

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
const expireLink = db.prepare('UPDATE snippets SET expires_at = ? WHERE id = ? AND expires_at > ?');
// Workspaces to delete: their link expired or is gone.
const deadWorkspaces = db.prepare(`SELECT id FROM snippets WHERE kind = 'workspace' AND expires_at <= ?
  UNION SELECT id FROM workspaces WHERE id NOT IN (SELECT id FROM snippets)`);
const allIds = db.prepare('SELECT id FROM workspaces');
// Per-workspace settings kept by other modules (created when those load): [table, workspace id column].
const SETTINGS_TABLES: [string, string][] = [['workspace_dev', 'id']];
const forgetSettings = (id: string | null) => {
  let n = 0;
  for (const [table, col] of SETTINGS_TABLES) {
    try {
      n += Number((id === null
        ? db.prepare(`DELETE FROM ${table} WHERE ${col} NOT IN (SELECT id FROM workspaces)`).run()
        : db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(id)).changes);
    } catch { /* table not there (feature off) */ }
  }
  return n;
};

export interface WorkspaceRow { id: string; template: string; net: number }
export const getWorkspace = (id: string) => selectWs.get(id) as WorkspaceRow | undefined;

export class BusyError extends Error {}

export const dir = (id: string) => join(WS.root, 'ws', id);
export const projectDir = (id: string) => join(dir(id), 'project');
const hostDir = (id: string) => `${WS.hostRoot}/ws/${id}`;

// ---- Activity: a workspace nobody used for WS_IDLE_MINUTES is stopped (its files stay). ----
const lastActive = new Map<string, number>();
export const touch = (id: string) => { lastActive.set(id, Date.now()); };
export const lastActivity = (id: string) => lastActive.get(id);

/** Set by the limits module (api/src/limits): the idle limit, a gate before a start, and a step after it. */
export const hooks = {
  idleLimitMs: (_id?: string) => WS.idleMs,
  canStart: async (_id: string): Promise<void> => {},
  afterStart: async (_id: string): Promise<void> => {},
};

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

const QUOTA_BASE = 100_000;
/** Size of a project: its plan's (hosted plans) or the install's defaults. */
export const specOf = (id: string) => hosted.projectSpec(id) ?? { cpus: WS.cpus, memoryMb: WS.memoryMb, diskMb: WS.diskMb };

async function setQuota(id: string, net: number, diskMb = specOf(id).diskMb) {
  const project = QUOTA_BASE + net;
  await helper(['xfs_quota', '-x',
    '-c', `project -s -p /ws/ws/${id} ${project}`,
    '-c', `limit -p bhard=${diskMb}m ihard=${WS.inodes} ${project}`, '/ws']);
  hosted.diskApplied(id, diskMb);
}

/** Removes quota entries (limits set to 0 drop the entry). */
async function clearQuotas(projects: number[]) {
  if (!projects.length) return;
  await helper(['xfs_quota', '-x', ...projects.flatMap(p => ['-c', `limit -p bhard=0 ihard=0 ${p}`]), '/ws']);
}

/** Quota projects of workspaces on the storage (report: "#<project> <used> <soft> <hard> …"). */
async function quotaProjects(): Promise<number[]> {
  const c = await call<{ Id: string }>('POST', '/containers/create', {
    Image: WS.helperImage, Cmd: ['xfs_quota', '-x', '-c', 'report -p -n -N', '/ws'], Labels: { 'runverse.ws.instance': WS.instance, 'runverse.ws.role': 'helper' },
    HostConfig: { Privileged: true, NetworkMode: 'none', Binds: [`${WS.hostRoot}:/ws`] },
  });
  try {
    await call('POST', `/containers/${c.Id}/start`);
    await call('POST', `/containers/${c.Id}/wait`, undefined, [200], 60_000);
    const logs = String((await docker('GET', `/containers/${c.Id}/logs?stdout=1`)).data);
    return [...logs.matchAll(/#(\d+)\s/g)].map(m => Number(m[1])).filter(p => p >= QUOTA_BASE && p < QUOTA_BASE + NET_COUNT);
  } finally {
    await docker('DELETE', `/containers/${c.Id}?force=1`);
  }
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
  try {
    await rm(dir(id), { recursive: true, force: true });
  } catch {
    // Not ours to delete (made by another user): the root helper does it.
    if (/^[a-z0-9]{8}$/.test(id)) await helper(['rm', '-rf', `/ws/ws/${id}`]);
  }
}

// ---- Containers ----
const inspect = async (id: string) => {
  const r = await docker('GET', `/containers/${containerName(id)}/json`);
  return r.status === 200 ? r.data as { State: { Running: boolean; Status: string }; Id: string; HostConfig?: { Memory?: number; NanoCpus?: number } } : null;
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
  const size = specOf(ws.id);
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
      Memory: size.memoryMb * 1024 * 1024,
      MemorySwap: size.memoryMb * 1024 * 1024,
      NanoCpus: Math.round(size.cpus * 1e9),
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
      hosted.startGate(id); // hosted plans: an empty fuel tank keeps the project asleep
      await hooks.canStart(id);
      const busy = await running();
      if (busy.length >= WS.maxRunning) throw new BusyError(`All ${WS.maxRunning} workspace slots are in use right now. Try again in a few minutes.`);
      await ensureNetwork(ws);
      // A size change (plan or picked size) takes effect here: the stopped container is made again.
      const size = specOf(id);
      let existing = state;
      if (existing && (existing.HostConfig?.Memory !== size.memoryMb * 1024 * 1024 || existing.HostConfig?.NanoCpus !== Math.round(size.cpus * 1e9))) {
        await docker('DELETE', `/containers/${containerName(id)}?force=1`);
        existing = null;
      }
      if (hosted.projectSpec(id) && hosted.diskOf(id) !== size.diskMb) await setQuota(id, ws.net, size.diskMb);
      if (!existing) await createContainer(ws);
      await call('POST', `/containers/${containerName(id)}/start`, undefined, [204, 304]);
      await connectApi(ws);
      touch(id);
      await hooks.afterStart(id).catch(() => {});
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

/** Removes a workspace network: every container on it is disconnected first. 404 is fine. */
async function removeNetwork(name: string): Promise<boolean> {
  const r = await docker('GET', `/networks/${name}`);
  if (r.status === 404) return false;
  for (const c of Object.keys(r.data?.Containers ?? {})) await docker('POST', `/networks/${name}/disconnect`, { Container: c, Force: true });
  const d = await docker('DELETE', `/networks/${name}`);
  if (![204, 404].includes(d.status)) throw new DockerError(d.status, `network ${name}: ${d.data?.message}`);
  return d.status === 204;
}

async function removeContainer(id: string): Promise<boolean> {
  const r = await docker('DELETE', `/containers/${id}?force=1&v=1`);
  if (![204, 404].includes(r.status)) throw new DockerError(r.status, `container ${id}: ${r.data?.message}`);
  return r.status === 204;
}

/**
 * Deletes everything a workspace has: shells, database sidecars with their disks, the workspace container,
 * its network (and so its /28), its files and disk quota, the preview's cookie names, its dev server settings
 * (the supervisor's state lives in the container's /tmp, so it goes with the container) and its rows.
 * Safe to call again: each step skips what is already gone. If a step fails, the link is expired at once
 * (nobody can use the workspace any more), its rows are kept and the reaper tries again a minute later.
 * Returns what it removed.
 */
export async function destroy(id: string): Promise<string[]> {
  const removed: string[] = [];
  const errors: string[] = [];
  const step = async (what: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch (e) { errors.push(`${what}: ${(e as Error).message}`); }
  };
  expireLink.run(Date.now(), id, Date.now());
  lastActive.delete(id);
  onStop.forEach(fn => fn(id)); // shells
  const ws = getWorkspace(id);
  await step('databases', async () => { removed.push(...await deleteDbs(id)); });
  await step('containers', async () => {
    const filters = encodeURIComponent(JSON.stringify({ label: [`runverse.ws=${id}`] }));
    const list = await call<{ Id: string; Names: string[] }[]>('GET', `/containers/json?all=1&filters=${filters}`);
    for (const c of list) if (await removeContainer(c.Id)) removed.push(`container ${c.Names[0]?.replace(/^\//, '')}`);
  });
  await step('network', async () => { if (await removeNetwork(networkName(id))) removed.push(`network ${networkName(id)}${ws ? ` (${subnet(ws.net).cidr})` : ''}`); });
  await step('files', async () => {
    if (!existsSync(dir(id))) return;
    await removeFiles(id);
    if (existsSync(dir(id))) throw new Error(`${dir(id)} is still there`);
    removed.push(`files ${hostDir(id)}`);
  });
  if (ws) await step('quota', async () => { await clearQuotas([QUOTA_BASE + ws.net]); removed.push(`quota project ${QUOTA_BASE + ws.net}`); });
  if (errors.length) throw new Error(`workspace ${id} not fully deleted, will retry: ${errors.join('; ')}`);
  const names = forgetNames(id);
  if (names) removed.push(`${names} preview cookie names`);
  if (forgetSettings(id)) removed.push('dev server settings');
  deleteWs.run(id);
  deleteLink.run(id);
  removed.push('rows');
  return removed;
}

/**
 * Startup sweep: whatever is left of workspaces that no longer exist (a crash or an older version that
 * deleted less): containers, networks, database sidecars and disks, folders, quota entries and rows.
 */
export async function sweepOrphans(): Promise<string[]> {
  const ids = new Set((allIds.all() as { id: string }[]).map(r => r.id));
  const exists = (id: string) => ids.has(id);
  const removed: string[] = [];
  const errors: string[] = [];
  // Each part on its own: one failure doesn't stop the others.
  const part = async (what: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch (e) { errors.push(`${what}: ${(e as Error).message}`); }
  };
  const nameId = (n: string) => /^\/?rvw-([a-z0-9]{8})(-[a-z]+)?$/.exec(n)?.[1];
  // Objects without an instance label (database sidecars made before 1.1.1, stray rvw-* objects) belong to
  // the install named on their workspace network, if that network is still there.
  const networks = await call<{ Name: string; Labels: Record<string, string> | null }[]>('GET', '/networks');
  const netInstance = new Map(networks.filter(n => n.Labels?.['runverse.ws.instance'])
    .map(n => [n.Name, n.Labels!['runverse.ws.instance']] as const));
  const ours = (labels: Record<string, string> | null | undefined, ws: string) => {
    if (labels?.['runverse.ws.instance']) return labels['runverse.ws.instance'] === WS.instance;
    const inst = netInstance.get(networkName(ws));
    return inst ? inst === WS.instance : owned(labels);
  };
  // Containers: this install's workspace containers, and stray rvw-* ones (database sidecars are below).
  await part('containers', async () => {
    for (const c of await call<{ Id: string; Names: string[]; Labels: Record<string, string> | null }[]>('GET', '/containers/json?all=1')) {
      const labels = c.Labels ?? {};
      if (labels['runverse.db'] || labels['runverse.ws.role'] === 'helper') continue;
      const ws = labels['runverse.ws'] ?? c.Names.map(nameId).find(Boolean);
      if (ws && ours(labels, ws) && !exists(ws) && await removeContainer(c.Id)) removed.push(`container ${c.Names[0]?.replace(/^\//, '')}`);
    }
  });
  await part('databases', async () => { removed.push(...await sweepDbs(exists, ours)); });
  // Networks: rvw-<id> of workspaces that no longer exist.
  await part('networks', async () => {
    for (const n of networks) {
      const ws = n.Labels?.['runverse.ws'] ?? nameId(n.Name);
      if (ws && n.Name === networkName(ws) && owned(n.Labels) && !exists(ws) && await removeNetwork(n.Name)) removed.push(`network ${n.Name}`);
    }
  });
  // Folders and quota entries on this install's storage.
  await part('files', async () => {
    for (const e of await readdir(join(WS.root, 'ws'), { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory() && !exists(e.name)) { await removeFiles(e.name); removed.push(`files ${hostDir(e.name)}`); }
    }
  });
  await part('quota', async () => {
    const nets = new Set((db.prepare('SELECT net FROM workspaces').all() as { net: number }[]).map(r => QUOTA_BASE + r.net));
    const stale = (await quotaProjects()).filter(p => !nets.has(p));
    await clearQuotas(stale);
    removed.push(...stale.map(p => `quota project ${p}`));
  });
  const names = forgetOrphanNames();
  if (names) removed.push(`${names} preview cookie names`);
  const settings = forgetSettings(null);
  if (settings) removed.push(`${settings} dev server settings`);
  if (errors.length) removed.push(`(failed: ${errors.join('; ')})`);
  return removed;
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
  // Every minute: stop idle workspaces, delete those whose link expired or was deleted.
  let reaping = false;
  const reap = async () => {
    if (reaping) return;
    reaping = true;
    try {
      for (const id of await running()) {
        const at = lastActive.get(id);
        if (at === undefined) { touch(id); continue; }
        if (Date.now() - at > hooks.idleLimitMs(id)) { log.info(`workspace ${id} idle, stopping`); await stop(id).catch(e => log.error(e)); }
      }
      for (const { id } of deadWorkspaces.all(Date.now()) as { id: string }[]) {
        try { log.info(`workspace ${id} expired or deleted, removed: ${(await destroy(id)).join(', ')}`); } catch (e) { log.error(e); }
      }
    } catch (e) { log.error(e); } finally { reaping = false; }
  };
  // Then, once at startup: leftovers of workspaces that no longer exist.
  void reap().then(async () => {
    try {
      const removed = await sweepOrphans();
      log.info(removed.length ? `orphan sweep removed: ${removed.join(', ')}` : 'orphan sweep: nothing left over');
    } catch (e) { log.error(e); }
  });
  setInterval(reap, 60_000).unref();
  log.info(`workspaces on: ${WS.instance}, runtime ${WS.runtime}, up to ${WS.maxRunning} running`);
}
