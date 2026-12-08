import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { PassThrough } from 'node:stream';
import { checkToken, deleteSnippet, getSnippet, saveSnippet, setLinkExpiry } from '../db.js';
import { isEnabled as authOn, validSession } from '../auth.js';
import { WS, containerName, previewUrl } from './config.js';
import { execCollect, execInput } from './docker.js';
import { FsError, clean, list, makeDir, move, readFile, remove, writeFile, zipTo } from './files.js';
import { BusyError, createFiles, destroy, getWorkspace, isRunning, onStop, restart, start, stop, touch } from './runtime.js';
import { dropSessions, handleTerminal } from './terminal.js';
import { availableTemplates, templateById } from './templates.js';
import { FuelEmptyError, hosted } from '../hosted.js';
import { copyDevSettings, defaultCommand, registerDevServer, saveDevSettings } from './devserver.js';

const ID = /^[a-z0-9]{8}$/;
const HOUR = 3_600_000, DAY = 24 * HOUR;
const EXPIRY: Record<string, number> = { '1d': DAY, '7d': 7 * DAY, '15d': 15 * DAY, '20d': 20 * DAY, '30d': 30 * DAY };
/** A project lives at most this long from today: extending can't go past it (the longest link anyone can make). */
const MAX_LIFE = Math.max(...Object.values(EXPIRY));

type Req = FastifyRequest<{ Params: { id: string }; Querystring: { path?: string; raw?: string } }>;

/** The workspace behind a link, or a 404 already sent. `owner`: the request carries the link's token. */
function load(req: Req, reply: FastifyReply, needOwner = false) {
  const { id } = req.params;
  const link = ID.test(id) ? getSnippet(id) : undefined;
  const ws = link?.kind === 'workspace' ? getWorkspace(id) : undefined;
  if (!link || !ws) { reply.code(404).send({ message: 'This workspace has expired or never existed.' }); return null; }
  const token = req.headers['x-workspace-token'];
  const owner = checkToken(id, typeof token === 'string' ? token : undefined);
  if (needOwner && !owner) { reply.code(403).send({ message: 'Only the owner of this workspace can do that. Make your own copy to edit it.' }); return null; }
  return { id, link, ws, owner };
}

// While the workspace runs, changes go through the container itself: gVisor only tells file watchers
// (Vite, Next, nodemon, Django's reloader) about changes made inside the sandbox.
async function inContainer(id: string, cmd: string[], input?: Buffer) {
  const r = await execInput(containerName(id), cmd, input);
  if (r.code !== 0) {
    const msg = r.output.replace(/^(sh|mkdir|mv|rm|cat): /gm, '').trim().split('\n').pop() ?? '';
    throw new FsError(/quota|space/i.test(msg) ? 507 : 400, /quota|space/i.test(msg) ? 'The workspace is full.' : msg || 'That did not work.');
  }
}
const at = (rel: string) => `/workspace/${rel}`;

const fail = (reply: FastifyReply, e: unknown) => {
  if (e instanceof FsError) return reply.code(e.status).send({ message: e.message });
  if (e instanceof BusyError) return reply.code(503).send({ message: e.message, busy: true });
  if (e instanceof FuelEmptyError) return reply.code(402).send({ message: e.message, limit: 'fuel', link: e.link });
  throw e;
};

export async function registerWorkspaces(app: FastifyInstance) {
  onStop.push(dropSessions);
  // File uploads and saves send the bytes as they are.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 50 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.get('/api/workspaces/templates', async () => ({
    enabled: WS.enabled,
    templates: WS.enabled ? availableTemplates() : [],
    idleMinutes: Math.round(WS.idleMs / 60_000),
  }));

  if (!WS.enabled) return;

  app.post<{ Body: { template: string; expiresIn: string } }>('/api/workspaces', {
    schema: {
      body: {
        type: 'object', required: ['template'], additionalProperties: false,
        properties: { template: { type: 'string', maxLength: 32 }, expiresIn: { type: 'string', enum: Object.keys(EXPIRY), default: '7d' } },
      },
    },
    config: { rateLimit: { max: WS.createsPerHour, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const t = templateById(req.body.template);
    if (!t || !availableTemplates().includes(t)) return reply.code(400).send({ message: 'Unknown project template.' });
    const link = saveSnippet({ language: t.id, files: [], folders: [], stdin: '' }, EXPIRY[req.body.expiresIn], 'workspace');
    try {
      await createFiles(link.id, t.id);
    } catch (e) {
      deleteSnippet(link.id, link.deleteToken);
      req.log.error(e);
      return reply.code(500).send({ message: 'The workspace could not be created. Try again in a moment.' });
    }
    // New projects with a dev server start it when the workspace opens ("Start on open" on by default).
    if (t.port && defaultCommand(t.id)) saveDevSettings(link.id, { autostart: true, command: defaultCommand(t.id) });
    return reply.code(201).send(link);
  });

  // Anyone with the link can make their own copy (dependencies included).
  app.post<{ Params: { id: string }; Body: { expiresIn: string } }>('/api/workspaces/:id/fork', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { expiresIn: { type: 'string', enum: Object.keys(EXPIRY), default: '7d' } } } },
    config: { rateLimit: { max: WS.createsPerHour, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const w = load(req as unknown as Req, reply);
    if (!w) return;
    const link = saveSnippet({ language: w.ws.template, files: [], folders: [], stdin: '' }, EXPIRY[req.body?.expiresIn ?? '7d'], 'workspace');
    try {
      await createFiles(link.id, w.ws.template, w.id);
      copyDevSettings(w.id, link.id);
    } catch (e) {
      deleteSnippet(link.id, link.deleteToken);
      req.log.error(e);
      return reply.code(500).send({ message: 'The copy could not be made. Try again in a moment.' });
    }
    return reply.code(201).send(link);
  });

  app.get('/api/workspaces/:id', async (req: Req, reply) => {
    const w = load(req, reply);
    if (!w) return;
    const t = templateById(w.ws.template);
    return {
      id: w.id, template: t ?? { id: w.ws.template, name: w.ws.template }, expiresAt: w.link.expiresAt,
      owner: w.owner, running: await isRunning(w.id),
      previewUrl: previewUrl(w.id, 0).replace(/-0\./, '-{port}.'),
      idleMinutes: Math.round(hosted.idleMs(w.id, WS.idleMs) / 60_000),
      maxDays: Math.round(MAX_LIFE / DAY),
    };
  });

  // The owner keeps the project longer: `days` more, but never past MAX_LIFE from now.
  app.post<{ Params: { id: string }; Body: { days: number } }>('/api/workspaces/:id/extend', {
    schema: { body: { type: 'object', required: ['days'], additionalProperties: false, properties: { days: { type: 'integer', minimum: 1, maximum: 30 } } } },
    config: { rateLimit: { max: 30, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const w = load(req as unknown as Req, reply, true);
    if (!w) return;
    const now = Date.now();
    const cap = now + MAX_LIFE;
    const next = Math.min(Math.max(w.link.expiresAt, now) + req.body.days * DAY, cap);
    // Less than an hour more is no extension: the project is already at the limit.
    if (next < w.link.expiresAt + HOUR) {
      return reply.code(400).send({ message: `This project already lives as long as it can (${Math.round(MAX_LIFE / DAY)} days from today).`, expiresAt: w.link.expiresAt });
    }
    if (!setLinkExpiry(w.id, next)) return reply.code(404).send({ message: 'This workspace has expired or never existed.' });
    return { expiresAt: next, maxExpiresAt: cap };
  });

  // "Import a project": the recovery key (the link's owner token, 144 random bits) gives ownership to
  // another browser. Strictly rate-limited per address, so keys can't be guessed here; never logged.
  app.post<{ Params: { id: string }; Body: { key: string } }>('/api/workspaces/:id/claim', {
    schema: {
      body: {
        type: 'object', required: ['key'], additionalProperties: false,
        properties: { key: { type: 'string', minLength: 24, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' } },
      },
    },
    config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const { id } = req.params;
    const link = ID.test(id) ? getSnippet(id) : undefined;
    const ws = link?.kind === 'workspace' ? getWorkspace(id) : undefined;
    // One answer for a wrong key and for a project that doesn't exist: nothing to learn by probing.
    if (!link || !ws || !checkToken(id, req.body.key)) return reply.code(403).send({ message: 'That link and recovery key do not match a project.' });
    const t = templateById(ws.template);
    return { id, expiresAt: link.expiresAt, template: { id: ws.template, name: t?.name ?? ws.template } };
  });

  for (const [action, fn] of [['start', start], ['stop', stop], ['restart', restart]] as const) {
    app.post(`/api/workspaces/:id/${action}`, { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req: Req, reply) => {
      const w = load(req, reply, true);
      if (!w) return;
      try { await fn(w.id); } catch (e) { return fail(reply, e); }
      return { running: action !== 'stop' };
    });
  }

  // Sent every minute while the editor is visible: an open, watched tab is not idle.
  app.post('/api/workspaces/:id/heartbeat', async (req: Req, reply) => {
    const w = load(req, reply, true);
    if (!w) return;
    const up = await isRunning(w.id);
    // x-rv-active: 0 means the tab is open but nobody typed, clicked or scrolled for a while: not activity.
    if (up && req.headers['x-rv-active'] !== '0') touch(w.id);
    const why = up ? null : hosted.stoppedFor(w.id);
    return why ? { running: up, stoppedFor: 'fuel', message: why, link: '/api/account' } : { running: up };
  });

  // Ports something listens on inside the workspace, so the preview can offer the dev server.
  app.get('/api/workspaces/:id/ports', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req: Req, reply) => {
    const w = load(req, reply);
    if (!w) return;
    if (!(await isRunning(w.id))) return { running: false, ports: [] };
    const { output } = await execCollect(containerName(w.id), ['cat', '/proc/net/tcp', '/proc/net/tcp6'], '1000:1000', 5000).catch(() => ({ output: '' }));
    const ports = new Set<number>();
    for (const line of output.split('\n')) {
      const f = line.trim().split(/\s+/);
      if (f[3] === '0A' && f[1]?.includes(':')) ports.add(parseInt(f[1].split(':')[1], 16));
    }
    ports.delete(7070);
    return { running: true, ports: [...ports].filter(p => p > 0).sort((a, b) => a - b) };
  });

  app.delete('/api/workspaces/:id', async (req: Req, reply) => {
    const w = load(req, reply, true);
    if (!w) return;
    // Everything goes, dev server settings included. If a step fails, the link is already expired and the reaper finishes the job.
    await destroy(w.id).catch(e => req.log.error(e));
    return reply.code(204).send();
  });

  app.get('/api/workspaces/:id/tree', async (req: Req, reply) => {
    const w = load(req, reply);
    if (!w) return;
    try { return await list(w.id, clean(req.query.path)); } catch (e) { return fail(reply, e); }
  });

  app.get('/api/workspaces/:id/file', async (req: Req, reply) => {
    const w = load(req, reply);
    if (!w) return;
    try {
      const path = clean(req.query.path);
      const f = await readFile(w.id, path);
      if (req.query.raw) {
        const name = path.slice(path.lastIndexOf('/') + 1).replace(/[^\w.-]/g, '_');
        return reply.header('content-type', 'application/octet-stream').header('content-disposition', `attachment; filename="${name}"`).send(f.content);
      }
      return { size: f.size, binary: f.binary, mtime: f.mtime, content: f.binary ? null : f.content.toString('utf8') };
    } catch (e) { return fail(reply, e); }
  });

  app.put('/api/workspaces/:id/file', async (req: Req, reply) => {
    const w = load(req, reply, true);
    if (!w) return;
    const body = Buffer.isBuffer(req.body) ? req.body : typeof req.body === 'string' ? Buffer.from(req.body) : null;
    if (!body) return reply.code(400).send({ message: 'Send the file content as application/octet-stream.' });
    try {
      touch(w.id);
      const path = clean(req.query.path);
      if (!path) throw new FsError(400, 'Pick a file.');
      if (await isRunning(w.id)) {
        await inContainer(w.id, ['sh', '-c', 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', 'sh', at(path)], body);
        return { ok: true };
      }
      return await writeFile(w.id, path, body);
    } catch (e) { return fail(reply, e); }
  });

  app.post<{ Params: { id: string }; Body: { op: 'mkdir' | 'move' | 'delete'; path: string; to?: string } }>('/api/workspaces/:id/fs', {
    schema: {
      body: {
        type: 'object', required: ['op', 'path'], additionalProperties: false,
        properties: { op: { type: 'string', enum: ['mkdir', 'move', 'delete'] }, path: { type: 'string', maxLength: 1024 }, to: { type: 'string', maxLength: 1024 } },
      },
    },
  }, async (req, reply) => {
    const w = load(req as unknown as Req, reply, true);
    if (!w) return;
    touch(w.id);
    try {
      const path = clean(req.body.path);
      if (path && await isRunning(w.id)) {
        const to = req.body.op === 'move' ? clean(req.body.to) : '';
        if (req.body.op === 'move' && (!to || to === path || to.startsWith(path + '/'))) throw new FsError(400, "That can't be moved there.");
        await inContainer(w.id, req.body.op === 'mkdir' ? ['mkdir', '--', at(path)]
          : req.body.op === 'delete' ? ['rm', '-rf', '--', at(path)]
          : ['sh', '-c', 'if [ -e "$2" ]; then echo "$2 already exists" >&2; exit 1; fi; mkdir -p -- "$(dirname -- "$2")" && mv -- "$1" "$2"', 'sh', at(path), at(to)]);
        return { ok: true };
      }
      if (req.body.op === 'mkdir') await makeDir(w.id, path);
      else if (req.body.op === 'move') await move(w.id, path, clean(req.body.to));
      else await remove(w.id, path);
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });

  registerDevServer(app, load as never);

  app.get('/api/workspaces/:id/zip', async (req: Req, reply) => {
    const w = load(req, reply);
    if (!w) return;
    const path = clean(req.query.path);
    const name = (path ? path.slice(path.lastIndexOf('/') + 1) : `runverse-${w.ws.template}-${w.id}`).replace(/[^\w.-]/g, '_');
    const out = new PassThrough();
    zipTo(w.id, path, out).catch(e => out.destroy(e));
    return reply.header('content-type', 'application/zip').header('content-disposition', `attachment; filename="${name}.zip"`).send(out);
  });
}

/** The Databases routes (/api/ws/:id/db/...) belong to a workspace: only its owner may use them. */
export function guardDatabaseRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    const m = /^\/api\/ws\/([^/?]+)\//.exec(req.url);
    if (!m) return;
    const id = decodeURIComponent(m[1]);
    const token = req.headers['x-workspace-token'];
    if (!WS.enabled || !ID.test(id) || getSnippet(id)?.kind !== 'workspace' || !getWorkspace(id)) {
      return reply.code(404).send({ message: 'Databases belong to a project workspace, and this one does not exist.' });
    }
    if (!checkToken(id, typeof token === 'string' ? token : undefined)) {
      return reply.code(403).send({ message: 'Only the owner of this workspace can use its databases.' });
    }
  });
}

/** WebSocket upgrades for terminals: /api/workspaces/<id>/terminal?token=… */
export function workspaceUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
  const m = /^\/api\/workspaces\/([a-z0-9]{8})\/terminal(\?|$)/.exec(req.url ?? '');
  const deny = (code: number, text: string) => { socket.end(`HTTP/1.1 ${code} ${text}\r\nconnection: close\r\n\r\n`); };
  if (!WS.enabled || !m) return deny(404, 'Not Found');
  if (authOn() && !validSession(req.headers.cookie)) return deny(401, 'Unauthorized');
  const id = m[1];
  const token = new URL(req.url ?? '/', 'http://x').searchParams.get('token') ?? undefined;
  const link = getSnippet(id);
  if (link?.kind !== 'workspace' || !checkToken(id, token)) return deny(403, 'Forbidden');
  handleTerminal(id, req, socket, head);
}
