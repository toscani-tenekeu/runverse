import http from 'node:http';
import { WS } from '../workspace/config.js';
import { destroy, getWorkspace, lastActivity, stop } from '../workspace/runtime.js';
import { getSnippet } from '../db.js';
import { LIMITS } from './config.js';
import { heatOf, usageOf } from './abuse.js';
import { inCidr } from './identity.js';
import { addBan, listBans, listFlags, ownerOf, removeBan } from './store.js';
import { memAvailableMb, runningNow, snapshot } from './slots.js';
import { runsInFlight } from './ratelimit.js';

// Admin endpoint for scripts/rv-admin.sh. It listens on the API container's own loopback (127.0.0.1:3002),
// which nothing outside the container can reach; the script runs `docker compose exec api wget …`.
// Answers are plain text tables (or JSON with ?json=1).

const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`;
};

function table(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '(none)\n';
  const cols = Object.keys(rows[0]);
  const cell = (v: unknown) => (v === null || v === undefined ? '-' : String(v));
  const w = cols.map(c => Math.max(c.length, ...rows.map(r => cell(r[c]).length)));
  const line = (vals: string[]) => vals.map((v, i) => v.padEnd(w[i])).join('  ').trimEnd();
  return [line(cols.map(c => c.toUpperCase())), ...rows.map(r => line(cols.map(c => cell(r[c]))))].join('\n') + '\n';
}

async function list() {
  const ids = await runningNow(true);
  const snap = snapshot();
  const now = Date.now();
  return ids.map(id => {
    const u = usageOf(id), h = heatOf(id), o = ownerOf(id), by = snap.startedBy[id];
    return {
      id, template: getWorkspace(id)?.template ?? '?',
      cpu: u ? `${Math.round(u.cpu * 100)}%` : '?', mem: u ? `${u.memMb}M` : '?',
      up: by ? ago(now - by.at) : '?', idle: lastActivity(id) ? ago(now - lastActivity(id)!) : '?',
      ip: o?.ip ?? by?.key ?? '?', browser: (o?.browser ?? by?.browser ?? '').slice(0, 12) || '-',
      state: h?.throttledAt ? 'THROTTLED' : h?.hotSince ? `hot ${ago(now - h.hotSince)}` : 'ok',
    };
  });
}

async function handle(method: string, path: string, q: URLSearchParams): Promise<unknown> {
  const parts = path.split('/').filter(Boolean);
  const [cmd, a] = parts;
  if (method === 'GET' && cmd === 'status') {
    const s = snapshot();
    return {
      slots: s.slots, running: s.running, starting: s.starting, waiting: s.waiting.length,
      idleLimitMinutes: s.idleLimitMinutes, memAvailableMb: await memAvailableMb(), minFreeMb: LIMITS.minFreeMb,
      runsInFlight: runsInFlight(), instance: WS.instance,
    };
  }
  if (method === 'GET' && cmd === 'list') return list();
  if (method === 'GET' && cmd === 'queue') return snapshot().waiting;
  if (method === 'GET' && cmd === 'bans') return listBans().map(x => ({ ...x, created_at: new Date(x.created_at).toISOString(), expires_at: x.expires_at ? new Date(x.expires_at).toISOString() : 'never' }));
  if (method === 'GET' && cmd === 'flags') return listFlags(Number(q.get('limit') ?? 50)).map(x => ({ ...x, created_at: new Date(x.created_at).toISOString() }));
  if (method === 'GET' && cmd === 'owner' && a) return ownerOf(a) ?? null;
  if (method === 'POST' && (cmd === 'stop' || cmd === 'delete') && a) {
    if (!getWorkspace(a)) throw Object.assign(new Error(`no workspace ${a}`), { status: 404 });
    if (cmd === 'stop') await stop(a); else await destroy(a);
    return { ok: true, [cmd === 'stop' ? 'stopped' : 'deleted']: a };
  }
  if (method === 'POST' && cmd === 'ban' && (a === 'ip' || a === 'browser') && q.get('value')) {
    const value = q.get('value')!; // an IP, an IPv6 /64 key, a CIDR range, or a browser id
    const hours = Number(q.get('hours') ?? 0) || undefined;
    addBan(a, value, q.get('reason') ?? 'admin', hours);
    // Their running workspaces stop now.
    const stopped: string[] = [];
    for (const id of await runningNow(true)) {
      const o = ownerOf(id);
      if (!o) continue;
      const match = a === 'browser' ? o.browser === value : inCidr(o.ip, value) || o.ip_key === value;
      if (match) { await stop(id).catch(() => {}); stopped.push(id); }
    }
    return { ok: true, banned: `${a} ${value}`, hours: hours ?? 'forever', stopped };
  }
  if (method === 'POST' && cmd === 'unban' && q.get('value')) {
    return { removed: removeBan(q.get('value')!, a === 'browser' ? 'browser' : 'ip') };
  }
  if (method === 'GET' && cmd === 'link' && a) return getSnippet(a) ? { exists: true } : { exists: false };
  throw Object.assign(new Error('unknown command'), { status: 404 });
}

export function startAdminServer(log: { info: (m: string) => void; error: (m: unknown) => void }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      const out = await handle(req.method ?? 'GET', url.pathname, url.searchParams);
      const text = url.searchParams.get('json') ? JSON.stringify(out, null, 2) + '\n'
        : Array.isArray(out) ? table(out as Record<string, unknown>[])
        : out && typeof out === 'object' ? Object.entries(out).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') || '-' : v}`).join('\n') + '\n'
        : JSON.stringify(out) + '\n';
      res.writeHead(200, { 'content-type': 'text/plain' }).end(text);
    } catch (e) {
      res.writeHead((e as { status?: number }).status ?? 500, { 'content-type': 'text/plain' }).end(`error: ${(e as Error).message}\n`);
    }
  });
  server.on('error', e => log.error(e));
  server.listen(LIMITS.adminPort, '127.0.0.1', () => log.info(`admin endpoint on 127.0.0.1:${LIMITS.adminPort}`));
}
