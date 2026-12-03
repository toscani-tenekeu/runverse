import http from 'node:http';
import type { Duplex } from 'node:stream';

// The smallest Docker Engine API client that does the job: JSON over the unix socket, plus the
// hijacked connection `docker exec -it` uses.
const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';

export class DockerError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function docker<T = any>(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request({
      socketPath: SOCKET, method, path,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
      timeout: timeoutMs,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let data: any = text;
        try { data = text ? JSON.parse(text) : null; } catch { /* plain text */ }
        resolve({ status: res.statusCode ?? 0, data });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Docker did not answer ${method} ${path}`)));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Like docker(), but any status outside `ok` is an error. */
export async function call<T = any>(method: string, path: string, body?: unknown, ok: number[] = [200, 201, 204], timeoutMs?: number): Promise<T> {
  const r = await docker<T>(method, path, body, timeoutMs);
  if (!ok.includes(r.status)) {
    const msg = (r.data as any)?.message ?? String(r.data);
    throw new DockerError(r.status, `${method} ${path}: ${r.status} ${msg}`);
  }
  return r.data;
}

/** Starts an exec with a TTY and returns the raw two-way stream (bytes in = keys, bytes out = screen). */
export function execStream(execId: string, tty = true): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({ Detach: false, Tty: tty }));
    const req = http.request({
      socketPath: SOCKET, method: 'POST', path: `/exec/${execId}/start`,
      headers: { 'content-type': 'application/json', 'content-length': payload.length, connection: 'Upgrade', upgrade: 'tcp' },
    });
    req.on('upgrade', (_res, socket, head) => {
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.on('response', res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => reject(new DockerError(res.statusCode ?? 0, Buffer.concat(chunks).toString() || 'exec failed')));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Runs a command in a container without a TTY and collects its output (stdout and stderr together). */
export async function execCollect(container: string, cmd: string[], user = '1000:1000', timeoutMs = 30_000): Promise<{ code: number; output: string }> {
  const { Id } = await call<{ Id: string }>('POST', `/containers/${container}/exec`, { AttachStdout: true, AttachStderr: true, Tty: true, User: user, Cmd: cmd });
  const stream = await execStream(Id);
  const chunks: Buffer[] = [];
  await new Promise<void>(resolve => {
    const t = setTimeout(() => { stream.destroy(); resolve(); }, timeoutMs);
    stream.on('data', c => chunks.push(c));
    stream.on('close', () => { clearTimeout(t); resolve(); });
    stream.on('end', () => { clearTimeout(t); resolve(); });
    stream.on('error', () => resolve());
  });
  const info = await call<{ ExitCode: number | null }>('GET', `/exec/${Id}/json`);
  return { code: info.ExitCode ?? -1, output: Buffer.concat(chunks).toString() };
}

/**
 * Runs a command in a container, feeding it `input` on stdin (no TTY, so bytes pass untouched).
 * Returns the exit code and what it printed (stdout and stderr, Docker's 8-byte frame headers removed).
 */
export async function execInput(container: string, cmd: string[], input?: Buffer, timeoutMs = 60_000): Promise<{ code: number; output: string }> {
  const { Id } = await call<{ Id: string }>('POST', `/containers/${container}/exec`, {
    AttachStdin: !!input, AttachStdout: true, AttachStderr: true, Tty: false, User: '1000:1000', WorkingDir: '/workspace', Cmd: cmd,
  });
  const stream = await execStream(Id, false);
  const chunks: Buffer[] = [];
  const done = new Promise<void>(resolve => {
    const t = setTimeout(() => { stream.destroy(); resolve(); }, timeoutMs);
    const end = () => { clearTimeout(t); resolve(); };
    stream.on('data', c => chunks.push(c));
    stream.on('end', end);
    stream.on('close', end);
    stream.on('error', end);
  });
  if (input) stream.end(input); // half-close: the command sees the end of its input
  await done;
  const raw = Buffer.concat(chunks);
  const out: Buffer[] = [];
  for (let i = 0; i + 8 <= raw.length;) {
    const len = raw.readUInt32BE(i + 4);
    out.push(raw.subarray(i + 8, i + 8 + len));
    i += 8 + len;
  }
  const info = await call<{ ExitCode: number | null }>('GET', `/exec/${Id}/json`);
  return { code: info.ExitCode ?? -1, output: Buffer.concat(out).toString() };
}
