import { isIPv4, isIPv6 } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { LIMITS } from './config.js';

// Who is asking. The API is only reachable from the nginx container, which always sets X-Rv-Client-Ip
// (overwriting whatever the visitor sent): behind Cloudflare it is CF-Connecting-IP, trusted only on the
// connection from the local tunnel; otherwise the connecting address. X-Forwarded-For is never read here.

export interface Visitor {
  /** The visitor's address as seen (IPv4, or IPv6). */
  ip: string;
  /** What limits and bans count by: the IPv4 address, or the IPv6 /64 (LIMIT_IPV6_PREFIX) as "2001:db8:1:2::/64". */
  key: string;
  /** Random id the editor keeps in localStorage (x-rv-browser): a second key, never the only one. */
  browser: string | null;
}

/** IPv6 address -> 8 groups of 16 bits (null if it doesn't parse). */
function groups(ip: string): number[] | null {
  ip = ip.split('%')[0];
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (v4) {
    const p = v4.slice(1).map(Number);
    ip = ip.slice(0, v4.index) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const parts = ip.split('::');
  if (parts.length > 2) return null;
  const a = parts[0] ? parts[0].split(':') : [];
  const b = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const fill = parts.length === 2 ? 8 - a.length - b.length : 0;
  if (fill < 0) return null;
  const out = [...a, ...Array(fill).fill('0'), ...b].map(h => parseInt(h, 16));
  return out.length === 8 && out.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? out : null;
}

/** "::ffff:1.2.3.4" -> "1.2.3.4"; anything else unchanged. */
export function normalizeIp(ip: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return m ? m[1] : ip;
}

/** The key limits count by: IPv4 as is, IPv6 cut to its /prefix network. */
export function ipKey(raw: string, prefix = LIMITS.ipv6Prefix): string {
  const ip = normalizeIp(raw.trim());
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return ip || 'unknown';
  const g = groups(ip);
  if (!g) return ip;
  const bits = Math.max(0, Math.min(128, prefix));
  const masked = g.map((v, i) => {
    const keep = Math.max(0, Math.min(16, bits - i * 16));
    return keep === 0 ? 0 : v & (0xffff << (16 - keep)) & 0xffff;
  });
  return `${masked.map(n => n.toString(16)).join(':').replace(/(^|:)0(:0)+(:|$)/, '::')}/${bits}`;
}

/** Does `ip` fall in `cidr` ("1.2.3.0/24", "2001:db8::/32") or equal it (no prefix)? */
export function inCidr(raw: string, cidr: string): boolean {
  const ip = normalizeIp(raw);
  const [net, len] = cidr.split('/');
  if (len === undefined) return normalizeIp(net) === ip || ipKey(ip) === cidr;
  const bits = Number(len);
  if (isIPv4(ip) && isIPv4(net)) {
    const n = (s: string) => s.split('.').reduce((a, p) => ((a << 8) | Number(p)) >>> 0, 0);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((n(ip) & mask) >>> 0) === ((n(net) & mask) >>> 0);
  }
  if (isIPv6(ip) && isIPv6(net)) {
    const a = groups(ip), b = groups(net);
    if (!a || !b) return false;
    for (let i = 0; i < 8; i++) {
      const keep = Math.max(0, Math.min(16, bits - i * 16));
      const m = keep === 0 ? 0 : (0xffff << (16 - keep)) & 0xffff;
      if ((a[i] & m) !== (b[i] & m)) return false;
    }
    return true;
  }
  return false;
}

const BROWSER = /^[A-Za-z0-9_-]{16,64}$/;

type Headers = IncomingMessage['headers'];
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export function visitorFrom(headers: Headers, remote: string | undefined, url?: string): Visitor {
  const forwarded = one(headers['x-rv-client-ip'])?.trim();
  const ip = normalizeIp(forwarded && (isIPv4(normalizeIp(forwarded)) || isIPv6(forwarded)) ? forwarded : remote ?? 'unknown');
  let browser = one(headers['x-rv-browser']) ?? null;
  if (!browser && url) browser = new URL(url, 'http://x').searchParams.get('browser');
  return { ip, key: ipKey(ip), browser: browser && BROWSER.test(browser) ? browser : null };
}

const cache = new WeakMap<object, Visitor>();
/** The visitor behind a Fastify request or a raw Node request (WebSocket upgrades). */
export function visitor(req: { headers: Headers; url?: string; raw?: IncomingMessage; socket?: { remoteAddress?: string } }): Visitor {
  const key = req.raw ?? req;
  let v = cache.get(key);
  if (!v) {
    const sock = req.raw?.socket ?? req.socket;
    v = visitorFrom(req.headers, sock?.remoteAddress, req.url);
    cache.set(key, v);
  }
  return v;
}
