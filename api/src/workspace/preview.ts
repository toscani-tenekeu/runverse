import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { getSnippet } from '../db.js';
import { parsePreviewHost, WS } from './config.js';
import { isRunning, relayAddress, touch } from './runtime.js';

// Dev server previews: https://<id>-<port>.<preview domain>/ is proxied to <port> inside workspace <id>,
// through the relay in the container (it also reaches servers that only listen on localhost).
// The Host header is kept, so apps build the right links; WebSockets (Vite/Next HMR) are passed through.
//
// Previews can live next to other sites on a shared parent domain (rv-<id>-<port>.example.com), so cookies are
// fenced in: a cookie the dev server sets is renamed rvp_<name> and made host-only (its Domain is dropped),
// and on the way in only rvp_ cookies are passed on, renamed back. Cookies of the parent domain or of
// other sites never reach the workspace, and a preview can't set a cookie for the parent domain.

const page = (status: number, title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>` +
  `<body style="font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1.5rem;color:#333">` +
  `<h1 style="font-size:20px">${title}</h1><p>${text}</p><p style="color:#888;font-size:13px">Runverse preview · ${status}</p>`;

type Target = { ip: string; port: number; id: string } | { status: number; title: string; text: string };

async function target(host: string | undefined): Promise<Target> {
  const t = parsePreviewHost(host);
  if (!t) return { status: 404, title: 'Unknown preview address', text: 'This address does not point to a workspace.' };
  const link = getSnippet(t.id);
  const ip = link?.kind === 'workspace' ? relayAddress(t.id) : null;
  if (!ip) return { status: 404, title: 'This workspace does not exist', text: 'Its link may have expired or been deleted.' };
  if (t.port === 7070) return { status: 404, title: 'Reserved port', text: 'Port 7070 is used by Runverse itself.' };
  if (!(await isRunning(t.id))) return { status: 503, title: 'This workspace is asleep', text: 'Open it in Runverse to start it again, then start your dev server.' };
  touch(t.id);
  return { ip, port: t.port, id: t.id };
}

function relay(ip: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: ip, port: 7070 });
    s.setTimeout(10_000, () => s.destroy(new Error('relay timeout')));
    s.once('error', reject);
    s.once('connect', () => { s.setTimeout(0); s.removeListener('error', reject); s.write(`${port}\n`); resolve(s); });
  });
}

const PREFIX = 'rvp_';
const SPECIAL = /^(__Host-|__Secure-)/i;

/** The visitor's Cookie header with only this preview's own cookies, under their real names (or none). */
export function inboundCookies(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header.join('; ') : header;
  if (!raw) return undefined;
  const kept: string[] = [];
  for (const part of raw.split(';')) {
    const pair = part.trim();
    const special = SPECIAL.exec(pair)?.[1] ?? '';
    if (pair.slice(special.length).startsWith(PREFIX)) kept.push(special + pair.slice(special.length + PREFIX.length));
  }
  return kept.length ? kept.join('; ') : undefined;
}

/** One Set-Cookie from the dev server, renamed rvp_<name> and host-only; null drops it. */
export function outboundCookie(line: string): string | null {
  const [pair, ...attrs] = line.split(';');
  const eq = pair.indexOf('=');
  if (eq < 1) return null;
  const name = pair.slice(0, eq).trim();
  const hasDomain = attrs.some(a => /^\s*domain\s*=/i.test(a));
  const special = SPECIAL.exec(name)?.[1] ?? '';
  if (special && hasDomain) return null; // a __Host-/__Secure- cookie aimed at another domain: refuse it
  const kept = attrs.filter(a => !/^\s*domain\s*=/i.test(a)).map(a => a.trim()).filter(Boolean);
  return [`${special}${PREFIX}${name.slice(special.length)}=${pair.slice(eq + 1).trim()}`, ...kept].join('; ');
}

/** Response headers as raw [name, value, …], with cookies fenced in and the preview kept out of search engines. */
function outboundHeaders(raw: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (name === 'x-robots-tag') continue;
    if (name === 'set-cookie') {
      const c = outboundCookie(raw[i + 1]);
      if (c) out.push(raw[i], c);
      continue;
    }
    out.push(raw[i], raw[i + 1]);
  }
  out.push('X-Robots-Tag', 'noindex, nofollow');
  if (WS.appOrigin) out.push('Content-Security-Policy', `frame-ancestors 'self' ${WS.appOrigin}`);
  return out;
}

const forwarded = (req: IncomingMessage) => ({
  'x-forwarded-host': req.headers['x-forwarded-host'] ?? req.headers.host ?? '',
  'x-forwarded-proto': req.headers['x-forwarded-proto'] ?? 'http',
  'x-forwarded-for': req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '',
});

async function onRequest(req: IncomingMessage, res: ServerResponse) {
  const t = await target(req.headers.host).catch(() => ({ status: 502, title: 'Preview unavailable', text: 'Try again in a moment.' }));
  if ('status' in t) { res.writeHead(t.status, { 'content-type': 'text/html; charset=utf-8' }).end(page(t.status, t.title, t.text)); return; }
  let sock: net.Socket;
  try { sock = await relay(t.ip, t.port); } catch {
    res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' }).end(page(502, 'Preview unavailable', 'The workspace is not answering. Try again in a moment.'));
    return;
  }
  const headers: http.OutgoingHttpHeaders = { ...req.headers, ...forwarded(req), connection: 'close' };
  const cookie = inboundCookies(req.headers.cookie);
  if (cookie) headers.cookie = cookie; else delete headers.cookie;
  const up = http.request({ method: req.method, path: req.url, createConnection: () => sock, headers }, upRes => {
    if (upRes.headers['x-runverse-relay'] === 'no-server') {
      upRes.resume();
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(502,
        `Nothing is running on port ${t.port}`,
        'Start your dev server in the terminal (for example <code>npm run dev</code> or <code>php artisan serve</code>), then reload.'));
      return;
    }
    res.writeHead(upRes.statusCode ?? 502, outboundHeaders(upRes.rawHeaders));
    upRes.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502).end(page(502, 'Preview unavailable', 'The dev server closed the connection.')); else res.destroy(); });
  req.pipe(up);
}

async function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
  socket.on('error', () => {});
  const t = await target(req.headers.host).catch(() => null);
  if (!t || 'status' in t) { socket.end('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n'); return; }
  let up: net.Socket;
  try { up = await relay(t.ip, t.port); } catch { socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n'); return; }
  const extra = forwarded(req);
  const lines = [`${req.method} ${req.url} HTTP/1.1`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    if (!(name in extra) && name !== 'cookie') lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
  }
  const cookie = inboundCookies(req.headers.cookie);
  if (cookie) lines.push(`Cookie: ${cookie}`);
  for (const [k, v] of Object.entries(extra)) lines.push(`${k}: ${v}`);
  up.write(lines.join('\r\n') + '\r\n\r\n');
  if (head.length) up.write(head);
  up.on('error', () => socket.destroy());
  socket.on('close', () => up.destroy());
  up.on('close', () => socket.destroy());
  up.on('data', () => touch(t.id));
  up.pipe(socket).pipe(up);
}

export function startPreviewServer(host: string, port: number) {
  const server = http.createServer((req, res) => void onRequest(req, res));
  server.on('upgrade', (req, socket, head) => void onUpgrade(req, socket, head));
  server.keepAliveTimeout = 5_000;
  server.listen(port, host);
  return server;
}
