// Life of the database sidecars: add, remove, start, stop, status, and the connection files.
import { randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as docker from './docker.js';
import * as disk from './disk.js';
import {
  connection, containerName, DEFS, dotenvSnippet, envSh, LIMITS, MB, mergeDotenv, NAMES, networkName, SQLITE_FILE,
  type EngineId, type ServerEngine,
} from './engines.js';
import { addRecord, allWorkspaces, record, records, removeRecord, type DbRecord } from './store.js';
import { DbError, fail } from './errors.js';
import { files } from './files.js';
import { closeClients, ping } from './clients.js';
import { serviceIp, workspaceNetwork } from '../workspace/runtime.js';
import { WS } from '../workspace/config.js';
import { hosted } from '../hosted.js';
import { setDiskMb } from './store.js';

// Server databases that start together with their workspace (see api/src/limits).
const LIMITS_RUNNING = Number(process.env.LIMIT_DB_RUNNING_PER_WORKSPACE) || 2;

export const WS_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const log = (msg: string) => console.log(`[db] ${msg}`);

const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const password = (n = 24) => Array.from({ length: n }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

// One lifecycle change at a time per workspace.
const locks = new Map<string, Promise<unknown>>();
function serial<T>(ws: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(ws) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(ws, next);
  next.finally(() => { if (locks.get(ws) === next) locks.delete(ws); }).catch(() => {});
  return next;
}

// What a sidecar is busy with (download, start…) or the last error, shown in the panel.
const jobs = new Map<string, { phase: 'downloading' | 'starting' | 'stopping' | 'removing'; error?: string }>();
const jobKey = (ws: string, e: EngineId) => `${ws}/${e}`;
const failures = new Map<string, string>();

// ---- network ----
const joined = new Set<string>();

/** Creates the workspace network if the workspace has not yet, and puts the API on it. */
// The network is the workspace's own (bridge rvw<id>, which the host firewall covers, and a fixed
// subnet): the workspaces module creates it and puts the API on it at a fixed address.
export async function ensureNetwork(ws: string) {
  const net = networkName(ws);
  if (!joined.has(net)) {
    await workspaceNetwork(ws);
    joined.add(net);
  }
}

/** Throws a clear message when the engine is not running; makes sure the API can reach it. */
export async function reachable(ws: string, engine: EngineId) {
  if (engine === 'sqlite') return;
  const job = jobs.get(jobKey(ws, engine));
  if (job) fail(`${NAMES[engine]} is ${job.phase}. Try again in a moment.`, 409);
  const info = await docker.inspect(containerName(ws, engine));
  if (!info?.State.Running) fail(`${NAMES[engine]} is stopped. Start it from the Databases panel.`, 409);
  if (!joined.has(networkName(ws))) await ensureNetwork(ws);
}

// ---- sidecars ----
/** Memory of a database: its project's plan (hosted plans) or the install's default. MongoDB needs a little more. */
const memoryOf = (ws: string, e: ServerEngine) => {
  const plan = hosted.dbSpec(ws)?.memoryMb;
  return (plan ? (e === 'mongo' ? Math.max(plan, DEFS.mongo.memoryMb) : plan) : DEFS[e].memoryMb) * MB;
};

/** A bigger plan gives the database a bigger disk (never a smaller one: the data stays). */
async function growDisk(r: DbRecord) {
  const want = hosted.dbSpec(r.ws)?.diskMb;
  if (!want || want <= r.diskMb) return;
  await disk.grow(containerName(r.ws, r.engine as ServerEngine), want);
  setDiskMb(r.ws, r.engine, want);
  r.diskMb = want;
}

async function create(r: DbRecord) {
  const e = r.engine as ServerEngine;
  const d = DEFS[e];
  const name = containerName(r.ws, e);
  const net = networkName(r.ws);
  await disk.ensure(name, r.diskMb);
  const memory = memoryOf(r.ws, e);
  await docker.createContainer(name, {
    Image: d.image,
    Hostname: d.host,
    Env: d.env(r),
    ...(d.cmd ? { Cmd: d.cmd(r) } : {}),
    Labels: { 'runverse.db': '1', 'runverse.workspace': r.ws, 'runverse.engine': e, 'runverse.ws.instance': WS.instance },
    HostConfig: {
      Memory: memory, MemorySwap: memory, NanoCpus: Math.round(LIMITS.cpus * 1e9), PidsLimit: LIMITS.pids,
      Mounts: [disk.mountFor(name, d.data)],
      NetworkMode: net,
      RestartPolicy: { Name: 'no' }, // started and stopped with the workspace
      SecurityOpt: ['no-new-privileges:true'],
      ShmSize: 64 * MB,
      LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '2' } },
    },
    // A fixed address too: code in the workspace (gVisor) finds the sidecar through /etc/hosts, not Docker's DNS.
    NetworkingConfig: { EndpointsConfig: { [net]: { Aliases: [d.host], IPAMConfig: { IPv4Address: serviceIp(r.ws, d.host) } } } },
  });
}

async function bringUp(r: DbRecord) {
  const e = r.engine as ServerEngine;
  const key = jobKey(r.ws, e);
  const name = containerName(r.ws, e);
  failures.delete(key);
  try {
    await ensureNetwork(r.ws);
    if (!(await docker.imageExists(DEFS[e].image))) {
      jobs.set(key, { phase: 'downloading' });
      log(`pulling ${DEFS[e].image}`);
      await docker.pull(DEFS[e].image);
    }
    jobs.set(key, { phase: 'starting' });
    const existing = await docker.inspect(name);
    if (!existing?.State.Running) await growDisk(r);
    if (!existing) await create(r);
    else {
      await disk.ensure(name, r.diskMb);
      const memory = memoryOf(r.ws, e);
      if (!existing.State.Running && existing.HostConfig.Memory !== memory) await docker.update(name, { Memory: memory, MemorySwap: memory });
    }
    await docker.start(name);
    // Wait until it answers (first start initialises the data folder, which takes a few seconds).
    const until = Date.now() + 120_000;
    jobs.delete(key);
    while (Date.now() < until) {
      if (await ping(r.ws, e)) { log(`${name} is ready`); return; }
      const info = await docker.inspect(name);
      if (!info?.State.Running) throw new DbError(`${NAMES[e]} stopped while starting${info?.State.OOMKilled ? ' (out of memory)' : ''}: ${(await docker.logs(name).catch(() => '')).trim().split('\n').slice(-3).join(' ')}`, 500);
      await new Promise(res => setTimeout(res, 1000));
    }
    throw new DbError(`${NAMES[e]} did not become ready within 2 minutes.`, 504);
  } catch (err) {
    failures.set(key, (err as Error).message);
    log(`${name}: ${(err as Error).message}`);
    throw err;
  } finally {
    jobs.delete(key);
  }
}

// ---- public API ----

/** Adds an engine. Server engines start in the background; the panel follows their status. */
export async function addEngine(ws: string, engine: EngineId): Promise<void> {
  if (record(ws, engine)) fail(`${NAMES[engine]} is already in this workspace.`, 409);
  const r: DbRecord = { ws, engine, password: engine === 'sqlite' ? '' : password(), rootPassword: engine === 'sqlite' ? '' : password(), diskMb: hosted.dbSpec(ws)?.diskMb ?? LIMITS.diskMb, createdAt: Date.now() };
  if (engine === 'sqlite') {
    // An empty but valid SQLite file at /workspace/database/database.sqlite (kept if one is already there).
    if (!(await files().read(ws, SQLITE_FILE))?.length) await files().write(ws, SQLITE_FILE, emptySqlite());
    addRecord(r);
    await writeEnv(ws).catch(err => log(`env: ${err.message}`));
    return;
  }
  if (!(await docker.available())) fail('Databases need access to Docker on this server.', 503);
  addRecord(r);
  jobs.set(jobKey(ws, engine), { phase: 'starting' });
  void serial(ws, () => bringUp(r)).then(() => writeEnv(ws)).catch(() => {});
  await writeEnv(ws).catch(err => log(`env: ${err.message}`));
}

/** Removes an engine and deletes its data. */
export async function removeEngine(ws: string, engine: EngineId) {
  const r = record(ws, engine);
  if (!r) fail(`This workspace has no ${NAMES[engine]} database.`, 404);
  await closeClients(ws, engine);
  if (engine === 'sqlite') {
    await files().remove(ws, SQLITE_FILE);
  } else {
    await serial(ws, async () => {
      const key = jobKey(ws, engine);
      jobs.set(key, { phase: 'removing' });
      try {
        const name = containerName(ws, engine as ServerEngine);
        await docker.remove(name);
        await disk.destroy(name);
      } finally { jobs.delete(key); failures.delete(key); }
    });
  }
  removeRecord(ws, engine);
  await writeEnv(ws).catch(err => log(`env: ${err.message}`));
  if (!records(ws).some(x => x.engine !== 'sqlite')) await leaveNetwork(ws);
}

/** Starts every database of a workspace (called when the workspace opens). Safe to call again. */
export async function startDbs(ws: string) {
  // At most LIMIT_DB_RUNNING_PER_WORKSPACE start with the workspace (the oldest ones); the panel starts others.
  const list = records(ws).filter(r => r.engine !== 'sqlite').sort((a, b) => a.createdAt - b.createdAt).slice(0, LIMITS_RUNNING);
  if (!list.length) return;
  await Promise.allSettled(list.map(r => serial(ws, async () => {
    const info = await docker.inspect(containerName(ws, r.engine as ServerEngine));
    if (info?.State.Running) { await ensureNetwork(ws); return; }
    await bringUp(r);
  })));
}

/** Stops every database of a workspace (called by the idle reaper). Data is kept. */
export async function stopDbs(ws: string) {
  const list = records(ws).filter(r => r.engine !== 'sqlite');
  await closeClients(ws);
  await Promise.allSettled(list.map(r => serial(ws, async () => {
    const name = containerName(ws, r.engine as ServerEngine);
    const key = jobKey(ws, r.engine);
    jobs.set(key, { phase: 'stopping' });
    try {
      await docker.stop(name, 15);
      await disk.release(name);
    } finally { jobs.delete(key); }
  })));
  await leaveNetwork(ws);
}

export async function restartEngine(ws: string, engine: ServerEngine) {
  const r = record(ws, engine);
  if (!r) fail(`This workspace has no ${NAMES[engine]} database.`, 404);
  await closeClients(ws, engine);
  await serial(ws, async () => { await docker.stop(containerName(ws, engine), 15); });
  void serial(ws, () => bringUp(r!)).catch(() => {});
}

export async function startEngine(ws: string, engine: ServerEngine) {
  const r = record(ws, engine);
  if (!r) fail(`This workspace has no ${NAMES[engine]} database.`, 404);
  jobs.set(jobKey(ws, engine), { phase: 'starting' });
  void serial(ws, () => bringUp(r!)).catch(() => {});
}

export async function stopEngine(ws: string, engine: ServerEngine) {
  await closeClients(ws, engine);
  await serial(ws, async () => {
    const name = containerName(ws, engine);
    await docker.stop(name, 15);
    await disk.release(name);
  });
}

/** The workspace was deleted: drop what is kept in memory about it. */
export function forget(ws: string) {
  joined.delete(networkName(ws));
  for (const e of ['mariadb', 'postgres', 'mongo', 'redis', 'sqlite'] as EngineId[]) { jobs.delete(jobKey(ws, e)); failures.delete(jobKey(ws, e)); }
}

// The workspaces module connects and disconnects the API (it also uses the network for previews).
async function leaveNetwork(ws: string) {
  joined.delete(networkName(ws));
}

export type Status = 'running' | 'starting' | 'downloading' | 'stopping' | 'removing' | 'stopped' | 'error';

/** Everything the panel shows for a workspace. */
export async function overview(ws: string) {
  const list = records(ws);
  const engines = await Promise.all(list.map(async r => {
    const info = connection(r);
    if (r.engine === 'sqlite') {
      return { engine: r.engine, name: NAMES[r.engine], status: 'running' as Status, info, createdAt: r.createdAt };
    }
    const e = r.engine as ServerEngine;
    const key = jobKey(ws, e);
    const c = await docker.inspect(containerName(ws, e));
    let status: Status;
    const job = jobs.get(key);
    if (job) status = job.phase;
    else if (!c) status = failures.has(key) ? 'error' : 'stopped';
    else if (!c.State.Running) status = failures.has(key) || c.State.OOMKilled || (c.State.ExitCode !== 0 && c.State.ExitCode !== 143 && c.State.ExitCode !== 137) ? 'error' : 'stopped';
    else if (locks.has(ws)) status = 'starting';
    else status = (await ping(ws, e)) ? 'running' : 'starting';
    return {
      engine: r.engine, name: NAMES[r.engine], status, info, createdAt: r.createdAt,
      error: status === 'error' ? failures.get(key) ?? (c?.State.OOMKilled ? 'Stopped: out of memory.' : c?.State.Error || `Exited with code ${c?.State.ExitCode}`) : undefined,
      image: DEFS[e].image,
      limits: { memoryMb: Math.round(memoryOf(ws, e) / MB), cpus: LIMITS.cpus, pids: LIMITS.pids, diskMb: r.diskMb, diskCapped: disk.MODE === 'loop' },
    };
  }));
  return { engines, dotenv: dotenvSnippet(list), envSh: envSh(list) };
}

/** Live use of one sidecar: memory, processes, disk. */
export async function usage(ws: string, engine: ServerEngine) {
  const name = containerName(ws, engine);
  const s = await docker.stats(name);
  let diskUse: { usedMb: number; sizeMb: number } | null = null;
  try { diskUse = disk.usageFromDf(await docker.exec(name, ['df', '-k', DEFS[engine].data])); } catch { /* stopped */ }
  return { memoryMb: s ? Math.round(s.memory / MB) : null, memoryLimitMb: s ? Math.round(s.memoryLimit / MB) : null, pids: s?.pids ?? null, disk: diskUse };
}

/** /workspace/.runverse/env.sh for the shell. */
export async function writeEnv(ws: string) {
  await files().write(ws, '.runverse/env.sh', Buffer.from(envSh(records(ws))), 0o600);
}

/** Puts the connection variables into /workspace/.env (or another env file), keeping everything else. */
export async function applyDotenv(ws: string, path = '.env') {
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_./-]{0,120}$/.test(path) || path.includes('..')) fail('Pick a file inside the workspace.');
  const current = (await files().read(ws, path))?.toString() ?? '';
  const next = mergeDotenv(current, records(ws));
  await files().write(ws, path, Buffer.from(next));
  return next;
}

function emptySqlite(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'rv-sqlite-'));
  try {
    const db = new DatabaseSync(join(dir, 'x.sqlite'));
    db.exec('PRAGMA user_version = 0; VACUUM');
    db.close();
    return readFileSync(join(dir, 'x.sqlite'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * After an API restart (a deploy recreates its container), rejoin the networks of the sidecars that
 * are still running, so the panel can reach them again.
 */
export async function reconnectRunning() {
  if (!(await docker.available())) return;
  const running = await docker.list(['runverse.db=1']).catch(() => []);
  const wss = new Set(running.filter(c => c.State === 'running').map(c => c.Labels['runverse.workspace']));
  for (const ws of wss) {
    if (ws && allWorkspaces().includes(ws)) await ensureNetwork(ws).catch(err => log(`rejoin ${ws}: ${err.message}`));
  }
}
