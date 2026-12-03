import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { call, execInput, execStream } from './docker.js';
import { containerName } from './config.js';
import { start, touch } from './runtime.js';
import { DEV_LOG_COMMAND } from './devserver.js';
import { LIMITS } from '../limits/config.js';

// Real shells in the workspace: `docker exec -it` with a TTY, bridged to a WebSocket.
// Browser -> server: binary frames are keystrokes; text frames are JSON: {type:'resize',cols,rows},
// {type:'close'} (the tab was closed: hang up now), {type:'ping'}.
// Server -> browser: binary frames are screen output; text frames {type:'session',id}, {type:'exit'}, {type:'error',message}.
// A shell outlives its WebSocket for a while, so reloading the page reattaches to it (dev server still running).

const MAX_PER_WORKSPACE = LIMITS.terminalsPerWorkspace;
const DETACHED_MS = 2 * 60_000;
const REPLAY_BYTES = 64 * 1024;

interface Session {
  sid: string; workspace: string; execId: string; stream: Duplex;
  ws: WebSocket | null; replay: Buffer[]; replaySize: number; timer?: NodeJS.Timeout;
}
const sessions = new Map<string, Session>();
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

const size = (v: unknown, d: number, max: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : d;
};

export function handleTerminal(id: string, req: IncomingMessage, socket: Duplex, head: Buffer) {
  wss.handleUpgrade(req, socket, head, ws => void connect(id, req, ws));
}

/** Hangs the shell up (SIGHUP: bash passes it on to its jobs, like closing a terminal window). */
async function hangUp(s: Session) {
  sessions.delete(s.sid);
  clearTimeout(s.timer);
  await execInput(containerName(s.workspace), ['sh', '-c', 'f=/tmp/.rv-sessions/$1; [ -f "$f" ] && kill -HUP "$(cat "$f")"; rm -f "$f"', 'sh', s.sid], undefined, 5000).catch(() => {});
  s.stream.destroy();
}

function attach(s: Session, ws: WebSocket) {
  clearTimeout(s.timer);
  if (s.ws && s.ws !== ws) s.ws.close(4000, 'Opened somewhere else');
  s.ws = ws;
  ws.send(JSON.stringify({ type: 'session', id: s.sid }));
  if (s.replay.length) ws.send(Buffer.concat(s.replay), { binary: true });
  ws.on('message', (data, isBinary) => {
    if (s.ws !== ws) return;
    if (isBinary) { touch(s.workspace); s.stream.write(data as Buffer); return; }
    try {
      const msg = JSON.parse(String(data));
      if (msg.type === 'resize') void call('POST', `/exec/${s.execId}/resize?h=${size(msg.rows, 24, 200)}&w=${size(msg.cols, 80, 500)}`).catch(() => {});
      else if (msg.type === 'close') void hangUp(s);
    } catch { /* ignore */ }
  });
  ws.on('close', () => {
    if (s.ws !== ws) return;
    s.ws = null;
    if (sessions.has(s.sid)) s.timer = setTimeout(() => void hangUp(s), DETACHED_MS);
  });
}

async function connect(id: string, req: IncomingMessage, ws: WebSocket) {
  ws.on('error', () => {});
  try {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const existing = sessions.get(q.get('session') ?? '');
    if (existing && existing.workspace === id) { attach(existing, ws); return; }
    if ([...sessions.values()].filter(s => s.workspace === id).length >= MAX_PER_WORKSPACE) {
      ws.send(JSON.stringify({ type: 'error', message: `${MAX_PER_WORKSPACE} terminals at most. Close one first.` }));
      ws.close(4429);
      return;
    }
    const cols = size(q.get('cols'), 80, 500), rows = size(q.get('rows'), 24, 200);
    await start(id);
    const sid = randomBytes(9).toString('base64url');
    const { Id: execId } = await call<{ Id: string }>('POST', `/containers/${containerName(id)}/exec`, {
      AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true,
      User: '1000:1000', WorkingDir: '/workspace',
      Env: [`COLUMNS=${cols}`, `LINES=${rows}`, 'TERM=xterm-256color', `RV_SESSION=${sid}`],
      // view=dev: the "dev server" tab follows the dev server's log instead of opening a shell.
      Cmd: q.get('view') === 'dev' ? DEV_LOG_COMMAND : ['/usr/local/bin/rv-shell'],
    });
    const stream = await execStream(execId);
    const s: Session = { sid, workspace: id, execId, stream, ws: null, replay: [], replaySize: 0 };
    sessions.set(sid, s);
    await call('POST', `/exec/${execId}/resize?h=${rows}&w=${cols}`).catch(() => {});
    stream.on('data', (chunk: Buffer) => {
      s.replay.push(chunk);
      s.replaySize += chunk.length;
      while (s.replaySize > REPLAY_BYTES && s.replay.length > 1) s.replaySize -= s.replay.shift()!.length;
      if (s.ws && s.ws.readyState === s.ws.OPEN) s.ws.send(chunk, { binary: true });
    });
    const end = () => {
      if (!sessions.delete(sid)) return;
      clearTimeout(s.timer);
      // A detached session (no browser attached) has no socket: both sides would be undefined.
      if (s.ws && s.ws.readyState === s.ws.OPEN) { s.ws.send(JSON.stringify({ type: 'exit' })); s.ws.close(1000); }
    };
    stream.on('end', end);
    stream.on('close', end);
    stream.on('error', end);
    if (ws.readyState !== ws.OPEN) { s.timer = setTimeout(() => void hangUp(s), DETACHED_MS); return; }
    attach(s, ws);
  } catch (e) {
    const message = e instanceof Error ? e.message : 'The terminal could not start.';
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'error', message }));
      ws.close(1011);
    }
  }
}

/** The workspace stopped: its shells are gone. */
export function dropSessions(workspace: string) {
  for (const s of sessions.values()) if (s.workspace === workspace) { sessions.delete(s.sid); clearTimeout(s.timer); s.stream.destroy(); s.ws?.close(1000); }
}
