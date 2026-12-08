import { readFileSync } from 'node:fs';
import Fastify, { type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { LANGUAGES, byId } from './languages.js';
import { execute, runtimes, type PistonResult, type PistonRuntime } from './piston.js';
import { COOKIE, isEnabled, checkLogin, initAuth, newSession, username, validSession } from './auth.js';
import { db, deleteSnippet, getSnippet, purgeExpired, saveSnippet, checkToken, type Snippet } from './db.js';
import { WS } from './workspace/config.js';
import { bindAddress, destroy, initWorkspaces } from './workspace/runtime.js';
import { guardDatabaseRoutes, registerWorkspaces, workspaceUpgrade } from './workspace/routes.js';
import { startPreviewServer } from './workspace/preview.js';
import { harnessFor, splitResponse, type HttpRequest } from './harness.js';
import { dbRoutes, reconnectRunning } from './db/index.js';
import { registerLimits } from './limits/index.js';
import { visitor } from './limits/identity.js';
import { registerFuel } from './fuel/index.js';
import { FuelEmptyError, hosted } from './hosted.js';

// Baked in at build time (Docker build args set by scripts/deploy.sh); package.json is the fallback.
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
const VERSION = process.env.RUNVERSE_VERSION || pkg.version || 'dev';
const COMMIT = process.env.RUNVERSE_COMMIT || 'unknown';

const RUNS_PER_MINUTE = Number(process.env.RUNS_PER_MINUTE ?? 30);
const SHARES_PER_HOUR = Number(process.env.SHARES_PER_HOUR ?? 20);
// Biggest workspace a run or a share link may carry (all file contents together).
const MAX_WORKSPACE_MB = Number(process.env.MAX_WORKSPACE_MB ?? 100);
const MAX_TOTAL_BYTES = MAX_WORKSPACE_MB * 1024 * 1024;
const MAX_FILES = 2000;
// Up to 5 levels of folders: "src/lib/util.py". Segments can't start with a dot, so no "..".
const PATH = '^([A-Za-z0-9_][A-Za-z0-9_.-]{0,63}/){0,4}[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$';

// JSON escaping makes a request body bigger than the files it carries, hence the 1.5x.
const PATH_RE = new RegExp(PATH);
const app = Fastify({ logger: { level: 'info' }, trustProxy: true, bodyLimit: Math.ceil(MAX_TOTAL_BYTES * 1.5) + 1024 * 1024 });

await app.register(rateLimit, {
  global: false,
  // The visitor's address from nginx (CF-Connecting-IP behind the tunnel), IPv6 per /64: see limits/identity.ts.
  keyGenerator: req => visitor(req).key,
  errorResponseBuilder: (_req, ctx) => ({
    statusCode: 429,
    error: 'Too many requests',
    message: `Slow down a little: you can try again in ${ctx.after}.`,
  }),
});

initAuth();
// Fair sharing and abuse limits (api/src/limits): before every route, so their hooks see all requests.
await registerLimits(app);

// With sign-in on, everything except the health check, the version and the auth routes needs a session.
app.addHook('onRequest', async (req, reply) => {
  if (!isEnabled()) return;
  const path = req.url.split('?')[0];
  if (!path.startsWith('/api/') || path === '/api/health' || path === '/api/version' || path.startsWith('/api/auth/')) return;
  if (!validSession(req.headers.cookie)) return reply.code(401).send({ message: 'Sign in to continue.' });
});

// Cross-site request forgery: a state-changing request must come from Runverse's own pages. Project previews
// live on other host names (often under the same parent domain, so SameSite cookies do not stop them): a request
// with a foreign Origin is refused, and one carrying the account cookie must say where it comes from.
const APP_ORIGIN = (process.env.FUEL_PUBLIC_URL || process.env.WS_APP_ORIGIN || '').trim().replace(/\/+$/, '');
const appOrigin = (() => { try { return APP_ORIGIN ? new URL(APP_ORIGIN).origin : null; } catch { return null; } })();
function sameOrigin(origin: string, host: string | undefined) {
  try {
    const u = new URL(origin);
    return appOrigin ? u.origin === appOrigin : !!host && u.host === host;
  } catch { return false; }
}
app.addHook('onRequest', async (req, reply) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' || !req.url.startsWith('/api/')) return;
  const origin = req.headers.origin;
  const signedIn = /(?:^|;\s*)(?:__Host-)?rv_account=/.test(req.headers.cookie ?? '');
  const ok = typeof origin === 'string' ? sameOrigin(origin, req.headers.host) : !signedIn;
  if (!ok) return reply.code(403).send({ message: 'This request did not come from Runverse.' });
});

const cookie = (value: string, maxAge: number, secure: boolean) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

app.get('/api/auth/me', async req => {
  if (!isEnabled()) return { authEnabled: false, authenticated: true };
  const authenticated = validSession(req.headers.cookie);
  return { authEnabled: true, authenticated, username: authenticated ? username() : undefined };
});

app.post<{ Body: { username: string; password: string } }>('/api/auth/login', {
  schema: {
    body: {
      type: 'object', required: ['username', 'password'], additionalProperties: false,
      properties: { username: { type: 'string', maxLength: 100 }, password: { type: 'string', maxLength: 200 } },
    },
  },
  config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
}, async (req, reply) => {
  if (!isEnabled()) return { ok: true };
  if (!checkLogin(req.body.username, req.body.password)) return reply.code(401).send({ message: 'Wrong username or password.' });
  const session = newSession();
  return reply.header('set-cookie', cookie(session.value, session.maxAge, req.protocol === 'https')).send({ ok: true });
});

app.post('/api/auth/logout', async (req, reply) =>
  reply.header('set-cookie', cookie('', 0, req.protocol === 'https')).send({ ok: true }));

const codeBody = {
  type: 'object',
  required: ['language', 'files'],
  additionalProperties: false,
  properties: {
    language: { type: 'string', maxLength: 32 },
    // Empty folders the user created; folders holding files come from the file paths.
    folders: { type: 'array', maxItems: MAX_FILES, default: [], items: { type: 'string', maxLength: 200, pattern: PATH } },
    stdin: { type: 'string', maxLength: 64 * 1024, default: '' },
    // Backend frameworks: the HTTP request to hand to the app (the preview's address bar, a link, a form).
    request: {
      type: 'object',
      required: ['method', 'path'],
      additionalProperties: false,
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] },
        path: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^/' },
        headers: { type: 'object', default: {}, maxProperties: 50, additionalProperties: { type: 'string', maxLength: 8192 } },
        body: { type: 'string', maxLength: 10 * 1024 * 1024, default: '' },
      },
    },
    files: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_FILES,
      items: {
        type: 'object',
        required: ['name', 'content'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', maxLength: 200, pattern: PATH },
          content: { type: 'string' },
        },
      },
    },
  },
} as const;

// How long a share link lives; the visitor picks one, 30 days at most.
const HOUR = 3_600_000, DAY = 24 * HOUR;
const EXPIRY: Record<string, number> = { '1h': HOUR, '1d': DAY, '7d': 7 * DAY, '15d': 15 * DAY, '20d': 20 * DAY, '30d': 30 * DAY };

const { request: _request, ...shareProperties } = codeBody.properties;
const shareBody = {
  ...codeBody,
  properties: { ...shareProperties, expiresIn: { type: 'string', enum: Object.keys(EXPIRY), default: '7d' } },
} as const;

// Hosted plans: runs burn Compute Fuel (the processor time Piston measured, and its memory for that long).
function fuelGate(req: FastifyRequest) {
  try { hosted.runGate(req); return null; } catch (e) {
    if (e instanceof FuelEmptyError) return { message: e.message, limit: 'fuel', link: e.link };
    throw e;
  }
}
function charge(req: FastifyRequest, result: PistonResult) {
  const cpu = (result.run?.cpu_time ?? 0) + (result.compile?.cpu_time ?? 0);
  const wall = (result.run?.wall_time ?? 0) + (result.compile?.wall_time ?? 0);
  try { hosted.chargeRun(req, cpu, wall); } catch (e) { req.log.error(e); }
}

// Shared checks for /run and /snippets beyond what the JSON schema covers.
function checkCode(body: Snippet): string | null {
  if (!byId.has(body.language)) return `Unknown language "${body.language}".`;
  const names = new Set(body.files.map(f => f.name));
  if (body.files.some(f => f.name.startsWith('__rv_'))) return 'File names starting with __rv_ are reserved by Runverse.';
  if (names.size !== body.files.length) return 'Two files have the same name.';
  const clash = body.files.find(f => names.has(f.name.slice(0, f.name.lastIndexOf('/'))));
  if (clash) return `${clash.name} is inside a folder that has the same name as a file.`;
  const total = body.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0);
  if (total > MAX_TOTAL_BYTES) return `Your files are too large (${MAX_WORKSPACE_MB} MB max in total).`;
  return null;
}

// Piston's gcc package appends ".c"/".cpp" to every file before compiling them all.
// Strip that extension from sources up front, point #includes at the renamed headers,
// and map the names back in the output so messages show the files the user wrote.
function adaptFiles(id: string, files: Snippet['files']) {
  const ext = id === 'c' ? '.c' : id === 'cpp' ? '.cpp' : null;
  if (!ext) return { files, tidy: (s: string) => s, error: null };
  // The compiler only picks up sources at the top level ("gcc *.c").
  const nested = files.find(f => f.name.includes('/') && f.name.endsWith(ext));
  if (nested) return { files, tidy: (s: string) => s, error: `Put ${ext} files at the top level. Only headers can go in folders (${nested.name}).` };
  const headers = files.map(f => f.name).filter(n => !n.endsWith(ext));
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const includes = headers.length ? new RegExp(`(#\\s*include\\s*")(${headers.map(esc).join('|')})"`, 'g') : null;
  return {
    files: files.map(f => ({
      name: f.name.endsWith(ext) ? f.name.slice(0, -ext.length) : f.name,
      content: includes ? f.content.replace(includes, `$1$2${ext}"`) : f.content,
    })),
    tidy: (s: string) => s
      .replace(/^chmod: cannot access 'a\.out'.*\n?/gm, '')
      .replace(new RegExp(`(${files.map(f => esc(f.name)).join('|')})${esc(ext)}\\b`, 'g'), '$1'),
    error: null,
  };
}

// Installed runtimes change only when someone runs languages.sh, so a short cache is enough.
let cache: { at: number; list: PistonRuntime[] } | null = null;
async function installed() {
  if (!cache || Date.now() - cache.at > 30_000) cache = { at: Date.now(), list: await runtimes() };
  return cache.list;
}

app.get('/api/health', async () => ({ ok: true }));

app.get('/api/version', async () => ({ version: VERSION, commit: COMMIT }));

app.get('/api/languages', async () => {
  const list = await installed();
  return LANGUAGES.map(({ pkg: _pkg, ...l }) => {
    // Browser languages and frameworks need nothing on the server.
    if (!l.runtime) return { ...l, installed: true, version: null };
    const rt = list.find(r => r.language === l.runtime);
    return { ...l, installed: !!rt, version: rt?.version ?? null };
  });
});

app.post<{ Body: Snippet & { request?: HttpRequest } }>('/api/run', {
  schema: { body: codeBody },
  config: { rateLimit: { max: RUNS_PER_MINUTE, timeWindow: '1 minute' } },
}, async (req, reply) => {
  const error = checkCode(req.body);
  if (error) return reply.code(400).send({ message: error });

  const lang = byId.get(req.body.language)!;
  if (!lang.runtime) return reply.code(400).send({ message: `${lang.name} runs in your browser, not on the server.` });
  const rt = (await installed()).find(r => r.language === lang.runtime);
  if (!rt) return reply.code(400).send({ message: `${lang.name} is not installed on this server.` });

  const { files, tidy, error: layoutError } = adaptFiles(lang.id, req.body.files);
  if (layoutError) return reply.code(400).send({ message: layoutError });
  const empty = fuelGate(req);
  if (empty) return reply.code(402).send(empty);

  // A backend framework answers one HTTP request per run: the harness goes first and reads the request from stdin.
  const harness = harnessFor(lang.id);
  const request = harness ? req.body.request ?? { method: 'GET', path: '/', headers: {}, body: '' } : null;
  const started = Date.now();
  const result = await execute({
    language: rt.language,
    version: rt.version,
    files: harness ? [harness, ...files] : files,
    stdin: request ? JSON.stringify(request) : req.body.stdin, // time and memory limits come from Piston's config (docker-compose.yml)
  });
  charge(req, result);
  const pick = (s?: typeof result.run) => s && { stdout: tidy(s.stdout), stderr: tidy(s.stderr), code: s.code, signal: s.signal };
  if (!harness) {
    return { run: pick(result.run), compile: pick(result.compile), durationMs: Date.now() - started, version: rt.version };
  }
  const { log, response } = splitResponse(result.run.stdout);
  return {
    run: { ...pick(result.run)!, stdout: log },
    compile: pick(result.compile),
    response,
    durationMs: Date.now() - started,
    version: rt.version,
  };
});

// A terminal command: run one line of bash in the same sandbox as /run, with a copy of the workspace files.
// Every command starts fresh, so only the current folder is carried over (the client sends it back).
const TERM_MARK = '\u001e__RV_CWD__';
const terminalBody = {
  type: 'object',
  required: ['files', 'command'],
  additionalProperties: false,
  properties: {
    files: codeBody.properties.files,
    folders: codeBody.properties.folders,
    cwd: { type: 'string', maxLength: 200, default: '', pattern: `^(${PATH.slice(1, -1)})?$` },
    command: { type: 'string', minLength: 1, maxLength: 4000 },
    // A backend framework's terminal runs in that framework's package, so "php artisan" or "python manage.py" work.
    language: { type: 'string', maxLength: 32 },
  },
} as const;

app.post<{ Body: { files: Snippet['files']; folders?: string[]; cwd: string; command: string; language?: string } }>('/api/terminal', {
  schema: { body: terminalBody },
  config: { rateLimit: { max: RUNS_PER_MINUTE, timeWindow: '1 minute' } },
}, async (req, reply) => {
  const { files, folders = [], cwd, command } = req.body;
  const error = checkCode({ language: 'bash', files, folders, stdin: '' });
  if (error) return reply.code(400).send({ message: error });
  const framework = req.body.language ? byId.get(req.body.language) : undefined;
  const runtime = framework?.kind === 'server' ? framework.runtime : 'bash';
  const rt = (await installed()).find(r => r.language === runtime);
  if (!rt) {
    return reply.code(400).send({
      message: runtime === 'bash'
        ? 'The terminal needs Bash, which is not installed on this server. Run ./scripts/languages.sh bash'
        : `${framework!.name} is not installed on this server.`,
    });
  }

  const empty = fuelGate(req);
  if (empty) return reply.code(402).send(empty);

  // Folder names only contain letters, digits, dot, dash, underscore and "/" (checked above), so quoting them is safe.
  const q = (v: string) => `'${v}'`;
  const dirs = [...new Set([...folders, ...(cwd ? [cwd] : [])])];
  const script = [
    '__rv_base=$PWD',
    'rm -f -- "$0"', // the runner must not show up in the user's file listing
    `trap 'case "$PWD" in "$__rv_base") __rv_rel= ;; "$__rv_base"/*) __rv_rel=\${PWD#"$__rv_base"/} ;; *) __rv_rel= ;; esac; printf "\\n${TERM_MARK}%s" "$__rv_rel"' EXIT`,
    dirs.length ? `mkdir -p ${dirs.map(q).join(' ')}` : ':',
    cwd ? `cd ${q(cwd)}` : ':',
    command,
    '',
  ].join('\n');

  const started = Date.now();
  const result = await execute({
    language: rt.language,
    version: rt.version,
    files: [{ name: '__rv_terminal.sh', content: script }, ...files],
    stdin: '',
  });
  charge(req, result);
  const out = result.run.stdout;
  const at = out.lastIndexOf(TERM_MARK);
  const nextCwd = at >= 0 ? out.slice(at + TERM_MARK.length).trim() : cwd;
  const tidy = (v: string) => v.replace(/(?:\.\/)?__rv_terminal\.sh: (?:line \d+: )?/g, '');
  const stdout = tidy((at >= 0 ? out.slice(0, at) : out).replace(/\n$/, ''));
  return {
    stdout,
    stderr: tidy(result.run.stderr),
    code: result.run.code,
    signal: result.run.signal,
    cwd: PATH_RE.test(nextCwd) || nextCwd === '' ? nextCwd : cwd,
    durationMs: Date.now() - started,
  };
});

app.post<{ Body: Snippet & { expiresIn: string } }>('/api/snippets', {
  schema: { body: shareBody },
  config: { rateLimit: { max: SHARES_PER_HOUR, timeWindow: '1 hour' } },
}, async (req, reply) => {
  const error = checkCode(req.body);
  if (error) return reply.code(400).send({ message: error });
  const { expiresIn, ...snippet } = req.body;
  return reply.code(201).send(saveSnippet(snippet, EXPIRY[expiresIn]));
});

app.get<{ Params: { id: string } }>('/api/snippets/:id', async (req, reply) => {
  const snippet = /^[a-z0-9]{8}$/.test(req.params.id) && getSnippet(req.params.id);
  if (!snippet) return reply.code(404).send({ message: 'This link has expired or never existed.' });
  // A project workspace's files live on disk: the editor loads them from /api/workspaces/<id>.
  if (snippet.kind === 'workspace') return { kind: 'workspace', language: snippet.language, files: [], folders: [], stdin: '', expiresAt: snippet.expiresAt };
  return snippet;
});

app.delete<{ Params: { id: string }; Headers: { 'x-delete-token'?: string } }>('/api/snippets/:id', async (req, reply) => {
  const token = req.headers['x-delete-token'];
  const valid = /^[a-z0-9]{8}$/.test(req.params.id) && typeof token === 'string';
  // Deleting a workspace's link deletes the workspace: its container, network and files.
  if (valid && getSnippet(req.params.id)?.kind === 'workspace' && checkToken(req.params.id, token)) {
    await destroy(req.params.id).catch(e => req.log.error(e)); // the reaper finishes a failed delete
    return reply.code(204).send();
  }
  const ok = valid && deleteSnippet(req.params.id, token);
  if (!ok) return reply.code(404).send({ message: 'This link was not found, or you cannot delete it.' });
  return reply.code(204).send();
});

app.setErrorHandler<{ validation?: unknown; statusCode?: number; message: string }>((err, _req, reply) => {
  if (err.validation) return reply.code(400).send({ message: err.message });
  if (err.statusCode === 429) return reply.code(429).send(err);
  app.log.error(err);
  reply.code(502).send({ message: 'The code runner is not responding. Try again in a moment.' });
});

// Databases of each workspace (sidecar containers), under /api/ws/:id/db.
guardDatabaseRoutes(app);
await app.register(dbRoutes);
void reconnectRunning().catch(err => app.log.warn(err, 'could not rejoin database networks'));

// Expired links already can't be opened; this just frees the space.
const purge = () => { const n = purgeExpired(); if (n) app.log.info(`deleted ${n} expired snippets`); };
purge();
setInterval(purge, HOUR).unref();

// Compute Fuel top-ups: off unless configured (api/src/fuel).
await registerFuel(app, db);

await registerWorkspaces(app);
await initWorkspaces(app.log);

// With workspaces on, listen only on the API's own network: workspace networks (which the API joins
// to reach dev servers) must not reach the API.
const host = await bindAddress();
app.server.on('upgrade', workspaceUpgrade);
await app.listen({ host, port: Number(process.env.PORT ?? 3000) });
if (WS.enabled) {
  startPreviewServer(host, WS.previewPort);
  app.log.info(`previews on ${host}:${WS.previewPort} for ${WS.previewUrl}`);
}
