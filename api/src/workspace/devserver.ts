import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db.js';
import { containerName } from './config.js';
import { execInput } from './docker.js';
import { isRunning, onStart, running, touch } from './runtime.js';
import { templateById } from './templates.js';

// The dev server: a command that runs detached in the workspace under a small supervisor, so it keeps
// running when its terminal tab is closed, and starts again by itself when the workspace starts
// ("Start on open"). Its output goes to /tmp/.rv-dev/log (tmpfs, gone when the workspace stops),
// which the "dev server" terminal tab follows.

db.exec(`CREATE TABLE IF NOT EXISTS workspace_dev (
  id TEXT PRIMARY KEY,
  autostart INTEGER NOT NULL DEFAULT 0,
  command TEXT NOT NULL
)`);
const selectDev = db.prepare('SELECT autostart, command FROM workspace_dev WHERE id = ?');
const upsertDev = db.prepare(`INSERT INTO workspace_dev (id, autostart, command) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET autostart = excluded.autostart, command = excluded.command`);
const deleteDev = db.prepare('DELETE FROM workspace_dev WHERE id = ?');

/** What "Start on open" runs for each template unless the owner changes it. Servers listen on all addresses. */
const DEFAULTS: Record<string, string> = {
  laravel: 'php artisan serve --host=0.0.0.0 --port=8000',
  php: 'php -S 0.0.0.0:8080',
  react: 'npm run dev -- --host 0.0.0.0',
  vue: 'npm run dev -- --host 0.0.0.0',
  svelte: 'npm run dev -- --host 0.0.0.0',
  next: 'npm run dev -- --hostname 0.0.0.0',
  express: 'npm run dev',
  django: 'python manage.py runserver 0.0.0.0:8000',
  flask: 'flask --app app run --debug --host 0.0.0.0 --port 5000',
  fastapi: 'fastapi dev main.py --host 0.0.0.0 --port 8000',
};
export const defaultCommand = (template: string) => DEFAULTS[template] ?? templateById(template)?.dev ?? '';

export interface DevSettings { autostart: boolean; command: string }
export function devSettings(id: string, template: string): DevSettings {
  const row = selectDev.get(id) as { autostart: number; command: string } | undefined;
  return row ? { autostart: !!row.autostart, command: row.command } : { autostart: false, command: defaultCommand(template) };
}
export const saveDevSettings = (id: string, s: DevSettings) => { upsertDev.run(id, s.autostart ? 1 : 0, s.command); };
export const forgetDevSettings = (id: string) => { deleteDev.run(id); };
/** A copy of a workspace keeps its dev server settings. */
export function copyDevSettings(from: string, to: string) {
  const row = selectDev.get(from) as { autostart: number; command: string } | undefined;
  if (row) upsertDev.run(to, row.autostart, row.command);
}

// The supervisor, run inside the container as the workspace user. `setsid` puts the dev server in its
// own session and process group: closing a terminal (SIGHUP to that shell's jobs) doesn't reach it, and
// Stop ends the whole group (npm -> node -> vite). The log is trimmed to its last 256 KB past 2 MB.
const SUPERVISOR = String.raw`
D=/tmp/.rv-dev
mkdir -p "$D"
alive() { [ -f "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; }
case "$1" in
start)
  if alive; then echo running; exit 0; fi
  printf '%s' "$2" > "$D/cmd"
  rm -f "$D/exit"
  printf '\n\033[2m$ %s\033[0m\n' "$2" >> "$D/log"
  setsid bash -c '
    D=/tmp/.rv-dev
    echo $$ > "$D/pid"
    cd /workspace 2>/dev/null || cd "$HOME"
    [ -f /etc/profile.d/runverse.sh ] && . /etc/profile.d/runverse.sh
    bash -c "$(cat "$D/cmd")" >> "$D/log" 2>&1 < /dev/null &
    child=$!
    ( while kill -0 $child 2>/dev/null; do
        sleep 15
        if [ "$(stat -c %s "$D/log" 2>/dev/null || echo 0)" -gt 2097152 ]; then
          tail -c 262144 "$D/log" > "$D/log.t" && cat "$D/log.t" > "$D/log"; rm -f "$D/log.t"
        fi
      done ) &
    wait $child
    code=$?
    echo $code > "$D/exit"
    printf "\n\033[2m[The dev server stopped, exit code %s.]\033[0m\n" $code >> "$D/log"
    rm -f "$D/pid"
  ' > /dev/null 2>&1 < /dev/null &
  echo started
  ;;
stop)
  if alive; then
    p=$(cat "$D/pid")
    kill -TERM -"$p" 2>/dev/null
    for i in 1 2 3 4 5 6 7 8 9 10 11 12; do kill -0 -"$p" 2>/dev/null || break; sleep 0.25; done
    kill -KILL -"$p" 2>/dev/null
    printf '\n\033[2m[Stopped.]\033[0m\n' >> "$D/log"
  fi
  rm -f "$D/pid"
  ;;
status)
  if alive; then echo running; elif [ -f "$D/exit" ]; then echo "exited $(cat "$D/exit")"; else echo stopped; fi
  ;;
esac
`;

const supervise = (id: string, action: 'start' | 'stop' | 'status', command = '') =>
  execInput(containerName(id), ['sh', '-c', SUPERVISOR, 'rv-dev', action, command], undefined, 20_000);

/** The command the "dev server" terminal tab runs: follows the log (Ctrl+C or closing the tab only stops following). */
export const DEV_LOG_COMMAND = ['sh', '-c', [
  'mkdir -p /tmp/.rv-sessions /tmp/.rv-dev',
  '[ -n "$RV_SESSION" ] && echo $$ > "/tmp/.rv-sessions/$RV_SESSION"',
  'touch /tmp/.rv-dev/log',
  'exec tail -n 400 -F /tmp/.rv-dev/log 2>/dev/null',
].join('; ')];

export interface DevStatus { state: 'running' | 'stopped' | 'exited'; exitCode?: number }
export async function devStatus(id: string): Promise<DevStatus> {
  if (!(await isRunning(id))) return { state: 'stopped' };
  const r = await supervise(id, 'status').catch(() => null);
  const out = r?.output.trim() ?? '';
  if (out === 'running') return { state: 'running' };
  const m = /^exited (\d+)/.exec(out);
  return m ? { state: 'exited', exitCode: Number(m[1]) } : { state: 'stopped' };
}

export async function startDev(id: string, command: string) {
  if (!command.trim()) throw new Error('Set a command for the dev server first.');
  const r = await supervise(id, 'start', command);
  if (r.code !== 0) throw new Error(r.output.trim() || 'The dev server could not start.');
}
export async function stopDev(id: string) { await supervise(id, 'stop'); }

/** "Start on open": runs when the workspace starts, and for running workspaces when the API starts. */
async function autostart(id: string, template: string | undefined, log: FastifyInstance['log']) {
  if (!template) return;
  const s = devSettings(id, template);
  if (!s.autostart || !s.command.trim()) return;
  try { await startDev(id, s.command); } catch (e) { log.warn({ id, err: e instanceof Error ? e.message : e }, 'dev server autostart failed'); }
}

type Load = (req: FastifyRequest, reply: FastifyReply, needOwner?: boolean) => { id: string; ws: { template: string }; owner: boolean } | null;

export function registerDevServer(app: FastifyInstance, load: Load) {
  onStart.push((id, template) => void autostart(id, template, app.log));
  // Workspaces still running when the API (re)starts: their dev server may have been stopped with it.
  void (async () => {
    db.exec('DELETE FROM workspace_dev WHERE id NOT IN (SELECT id FROM workspaces)');
    for (const id of await running().catch(() => [] as string[])) {
      const row = db.prepare('SELECT template FROM workspaces WHERE id = ?').get(id) as { template: string } | undefined;
      await autostart(id, row?.template, app.log);
    }
  })();

  app.get('/api/workspaces/:id/dev', async (req, reply) => {
    const w = load(req, reply);
    if (!w) return;
    return { ...devSettings(w.id, w.ws.template), defaultCommand: defaultCommand(w.ws.template), ...(await devStatus(w.id)) };
  });

  app.put<{ Body: DevSettings }>('/api/workspaces/:id/dev', {
    schema: {
      body: {
        type: 'object', required: ['autostart', 'command'], additionalProperties: false,
        properties: { autostart: { type: 'boolean' }, command: { type: 'string', maxLength: 500 } },
      },
    },
  }, async (req, reply) => {
    const w = load(req, reply, true);
    if (!w) return;
    const command = req.body.command.replace(/[\r\n]+/g, ' ').trim();
    if (req.body.autostart && !command) return reply.code(400).send({ message: 'Set a command for the dev server first.' });
    saveDevSettings(w.id, { autostart: req.body.autostart, command });
    return devSettings(w.id, w.ws.template);
  });

  app.post<{ Params: { id: string; action: string } }>('/api/workspaces/:id/dev/:action', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const w = load(req, reply, true);
    if (!w) return;
    const { action } = req.params;
    if (!['start', 'stop', 'restart'].includes(action)) return reply.code(404).send({ message: 'Unknown action.' });
    if (!(await isRunning(w.id))) return reply.code(409).send({ message: 'Start the workspace first.' });
    touch(w.id);
    try {
      if (action !== 'start') await stopDev(w.id);
      if (action !== 'stop') await startDev(w.id, devSettings(w.id, w.ws.template).command);
    } catch (e) {
      return reply.code(400).send({ message: e instanceof Error ? e.message : 'That did not work.' });
    }
    return devStatus(w.id);
  });
}
