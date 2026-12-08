// A small Docker Engine API client over the Unix socket: just what the database sidecars need.
import http from 'node:http';
import { DbError } from './errors.js';

const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
// No version prefix: the daemon answers with its own API version (Docker 29 refuses old ones).
const API = '';

interface Res { status: number; body: Buffer }

function call(method: string, path: string, body?: unknown, opts: { raw?: Buffer; contentType?: string; timeoutMs?: number } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.raw ?? (body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
    const req = http.request({
      socketPath: SOCKET, method, path: API + path,
      headers: payload ? { 'content-type': opts.contentType ?? 'application/json', 'content-length': payload.length } : {},
      timeout: opts.timeoutMs ?? 60_000,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Docker did not answer in time.')));
    req.on('error', err => reject((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'EACCES'
      ? new DbError('Databases need access to Docker (mount /var/run/docker.sock into the API container).', 503)
      : err));
    if (payload) req.write(payload);
    req.end();
  });
}

async function json<T>(method: string, path: string, body?: unknown, ok: number[] = [200, 201, 204, 304]): Promise<T> {
  const res = await call(method, path, body);
  if (!ok.includes(res.status)) throw dockerError(res);
  return (res.body.length ? JSON.parse(res.body.toString()) : null) as T;
}

function dockerError(res: Res) {
  let message = res.body.toString();
  try { message = JSON.parse(message).message ?? message; } catch { /* plain text */ }
  return new DbError(`Docker: ${message.trim() || `status ${res.status}`}`, 502);
}

export async function available(): Promise<boolean> {
  try { return (await call('GET', '/_ping', undefined, { timeoutMs: 3000 })).status === 200; } catch { return false; }
}

// ---- containers ----
export interface ContainerInfo {
  Id: string;
  Name: string;
  State: { Status: string; Running: boolean; StartedAt: string; OOMKilled: boolean; ExitCode: number; Error: string };
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
  HostConfig: { Memory: number; NanoCpus: number; PidsLimit: number };
}

export async function inspect(name: string): Promise<ContainerInfo | null> {
  const res = await call('GET', `/containers/${encodeURIComponent(name)}/json`);
  if (res.status === 404) return null;
  if (res.status !== 200) throw dockerError(res);
  return JSON.parse(res.body.toString());
}

export const createContainer = (name: string, spec: unknown) =>
  json<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(name)}`, spec);

export async function start(name: string) {
  const res = await call('POST', `/containers/${encodeURIComponent(name)}/start`);
  if (![204, 304].includes(res.status)) throw dockerError(res);
}

export async function stop(name: string, seconds = 10) {
  const res = await call('POST', `/containers/${encodeURIComponent(name)}/stop?t=${seconds}`, undefined, { timeoutMs: (seconds + 20) * 1000 });
  if (![204, 304, 404].includes(res.status)) throw dockerError(res);
}

export async function update(name: string, body: Record<string, unknown>) {
  const res = await call('POST', `/containers/${encodeURIComponent(name)}/update`, body);
  if (res.status !== 200) throw dockerError(res);
}

export async function remove(name: string) {
  const res = await call('DELETE', `/containers/${encodeURIComponent(name)}?force=true&v=true`);
  if (![204, 404].includes(res.status)) throw dockerError(res);
}

export async function wait(name: string, timeoutMs = 120_000): Promise<number> {
  const res = await call('POST', `/containers/${encodeURIComponent(name)}/wait`, undefined, { timeoutMs });
  if (res.status !== 200) throw dockerError(res);
  return JSON.parse(res.body.toString()).StatusCode as number;
}

/** stdout+stderr of a finished container (the multiplexed stream, frame headers removed). */
export async function logs(name: string): Promise<string> {
  const res = await call('GET', `/containers/${encodeURIComponent(name)}/logs?stdout=1&stderr=1&tail=200`);
  if (res.status !== 200) throw dockerError(res);
  const b = res.body;
  const out: Buffer[] = [];
  for (let i = 0; i + 8 <= b.length;) {
    const size = b.readUInt32BE(i + 4);
    out.push(b.subarray(i + 8, i + 8 + size));
    i += 8 + size;
  }
  return Buffer.concat(out).toString();
}

export async function stats(name: string): Promise<{ memory: number; memoryLimit: number; pids: number } | null> {
  const res = await call('GET', `/containers/${encodeURIComponent(name)}/stats?stream=false&one-shot=true`, undefined, { timeoutMs: 8000 });
  if (res.status !== 200) return null;
  const s = JSON.parse(res.body.toString());
  const cache = s.memory_stats?.stats?.inactive_file ?? 0;
  return { memory: Math.max(0, (s.memory_stats?.usage ?? 0) - cache), memoryLimit: s.memory_stats?.limit ?? 0, pids: s.pids_stats?.current ?? 0 };
}

export async function list(labels: string[]): Promise<{ Names: string[]; State: string; Labels: Record<string, string> }[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: labels }));
  return json('GET', `/containers/json?all=true&filters=${filters}`);
}

// ---- networks ----
export async function networkExists(name: string) {
  const res = await call('GET', `/networks/${encodeURIComponent(name)}`);
  if (res.status === 404) return false;
  if (res.status !== 200) throw dockerError(res);
  return true;
}

export async function createNetwork(name: string, labels: Record<string, string>) {
  const res = await call('POST', '/networks/create', { Name: name, Driver: 'bridge', CheckDuplicate: true, Labels: labels });
  // 409: someone (the workspace) created it at the same moment.
  if (![201, 409].includes(res.status)) throw dockerError(res);
}

export async function connect(network: string, container: string) {
  const res = await call('POST', `/networks/${encodeURIComponent(network)}/connect`, { Container: container });
  if (res.status === 200) return;
  // Already connected is fine.
  if (res.status === 403 && /already exists|already attached/i.test(res.body.toString())) return;
  throw dockerError(res);
}

export async function disconnect(network: string, container: string) {
  const res = await call('POST', `/networks/${encodeURIComponent(network)}/disconnect`, { Container: container, Force: true });
  if (![200, 404].includes(res.status) && !/is not connected/i.test(res.body.toString())) throw dockerError(res);
}

// ---- volumes and images ----
export async function removeVolume(name: string) {
  const res = await call('DELETE', `/volumes/${encodeURIComponent(name)}?force=true`);
  if (![204, 404].includes(res.status)) throw dockerError(res);
}

/** Names of the volumes whose name contains `name`. */
export async function listVolumes(name: string): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ name: [name] }));
  const r = await json<{ Volumes: { Name: string }[] | null }>('GET', `/volumes?filters=${filters}`);
  return (r.Volumes ?? []).map(v => v.Name);
}

export async function imageExists(image: string) {
  return (await call('GET', `/images/${encodeURIComponent(image)}/json`)).status === 200;
}

export async function pull(image: string) {
  const [from, tag = 'latest'] = image.split(/:(?=[^/]+$)/);
  const res = await call('POST', `/images/create?fromImage=${encodeURIComponent(from)}&tag=${encodeURIComponent(tag)}`, undefined, { timeoutMs: 15 * 60_000 });
  if (res.status !== 200) throw dockerError(res);
  // Errors during a pull arrive inside the progress stream.
  const last = res.body.toString().trim().split('\n').pop() ?? '';
  try { const m = JSON.parse(last); if (m.error) throw new DbError(`Docker could not download ${image}: ${m.error}`, 502); } catch (e) { if (e instanceof DbError) throw e; }
}

// ---- files (tar archives in and out of a container, which may be stopped) ----
export async function putArchive(container: string, dir: string, tar: Buffer) {
  const res = await call('PUT', `/containers/${encodeURIComponent(container)}/archive?path=${encodeURIComponent(dir)}`, undefined, { raw: tar, contentType: 'application/x-tar' });
  if (res.status !== 200) throw dockerError(res);
}

export async function getArchive(container: string, path: string): Promise<Buffer | null> {
  const res = await call('GET', `/containers/${encodeURIComponent(container)}/archive?path=${encodeURIComponent(path)}`);
  if (res.status === 404) return null;
  if (res.status !== 200) throw dockerError(res);
  return res.body;
}

/** Runs a command in a running container and returns its output (with a TTY, so one plain stream). */
export async function exec(name: string, cmd: string[], timeoutMs = 15_000): Promise<string> {
  const { Id } = await json<{ Id: string }>('POST', `/containers/${encodeURIComponent(name)}/exec`, { Cmd: cmd, AttachStdout: true, AttachStderr: true, Tty: true });
  const res = await call('POST', `/exec/${Id}/start`, { Detach: false, Tty: true }, { timeoutMs });
  return res.body.toString();
}

/** Runs a short-lived helper container to completion and returns its exit code and output. */
export async function runOnce(name: string, spec: Record<string, unknown>, timeoutMs = 120_000): Promise<{ code: number; output: string }> {
  await remove(name);
  await createContainer(name, spec);
  try {
    await start(name);
    const code = await wait(name, timeoutMs);
    return { code, output: await logs(name) };
  } finally {
    await remove(name).catch(() => {});
  }
}
