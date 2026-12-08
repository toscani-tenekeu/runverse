import { db } from '../db.js';

// Cookies of a preview (rv-<id>-<port>.<domain>). Names are kept as the dev server sets them, so page
// JavaScript finds them (Laravel's XSRF-TOKEN, read by axios), but every cookie is host-only: its Domain is
// dropped, so a preview can't set a cookie for the parent domain or for another preview.
//
// The browser still sends the parent domain's own cookies (set on .<domain> by other sites there) to every
// preview. On the way in, a cookie is passed on if this preview set that name itself, or if its name is not
// one of those parent-domain cookies below. KmerHosting's own cookies are never passed on, not even when the
// preview set that name: the browser would send the site's cookie of that name along with the preview's.

/**
 * First-party cookies of the parent domain (kmerhosting.com): the site, the dashboard (Supabase auth),
 * the forum, Cloudflare and analytics. A preview never receives them unless it set that name itself.
 * Exact names, or a prefix when the entry ends with "*".
 */
export const PARENT_DOMAIN_COOKIES = [
  'kh_locale', 'kh_ref', 'kh_ref_sub', 'kmerhosting_auth_hint', 'CookieConsent', 'forum_session', '_gid',
  'sb-*', '__cf*', 'cf_*', '_ga*', 'dash*',
];

/**
 * KmerHosting's own cookies (kh_ref, kh_ref_sub, kh_locale, kmerhosting_auth_hint, and any new kh_* name):
 * never passed to a preview, and a preview can't set them.
 */
export const KMERHOSTING_COOKIES = ['kh_*', 'kmerhosting_*'];

const matcher = (list: string[]) => {
  const exact = new Set(list.filter(n => !n.endsWith('*')).map(n => n.toLowerCase()));
  const prefixes = list.filter(n => n.endsWith('*')).map(n => n.slice(0, -1).toLowerCase());
  return (name: string) => {
    const n = name.toLowerCase().replace(SPECIAL, '');
    return exact.has(n) || prefixes.some(p => n.startsWith(p));
  };
};
const SPECIAL = /^(__Host-|__Secure-)/i;
export const isKmerHostingCookie = matcher(KMERHOSTING_COOKIES);
const inParentList = matcher(PARENT_DOMAIN_COOKIES);
export const isParentDomainCookie = (name: string) => isKmerHostingCookie(name) || inParentList(name);

/** Cookie names one preview (workspace + port) set; the oldest are forgotten past this many. */
export const MAX_NAMES = 200;

db.exec(`CREATE TABLE IF NOT EXISTS preview_cookies (
  ws TEXT NOT NULL,
  port INTEGER NOT NULL,
  name TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (ws, port, name)
)`);
const selectNames = db.prepare('SELECT name FROM preview_cookies WHERE ws = ? AND port = ? ORDER BY seen_at');
const upsert = db.prepare('INSERT INTO preview_cookies (ws, port, name, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (ws, port, name) DO UPDATE SET seen_at = excluded.seen_at');
const trim = db.prepare(`DELETE FROM preview_cookies WHERE ws = ? AND port = ? AND name NOT IN
  (SELECT name FROM preview_cookies WHERE ws = ? AND port = ? ORDER BY seen_at DESC LIMIT ${MAX_NAMES})`);
const deleteWs = db.prepare('DELETE FROM preview_cookies WHERE ws = ?');

// Names in memory too (insertion order = oldest first), so a request doesn't read the database.
const cache = new Map<string, Set<string>>();
const key = (ws: string, port: number) => `${ws}:${port}`;

export function knownNames(ws: string, port: number): Set<string> {
  const k = key(ws, port);
  let s = cache.get(k);
  if (!s) {
    s = new Set((selectNames.all(ws, port) as { name: string }[]).map(r => r.name));
    cache.set(k, s);
  }
  return s;
}

/** The dev server set these cookies: remember their names. */
export function rememberNames(ws: string, port: number, names: string[]) {
  if (!names.length) return;
  const s = knownNames(ws, port);
  const now = Date.now();
  let added = false;
  for (const n of names) {
    if (s.has(n)) { s.delete(n); s.add(n); } else { s.add(n); added = true; }
    upsert.run(ws, port, n, now);
  }
  if (added && s.size > MAX_NAMES) {
    for (const n of s) { if (s.size <= MAX_NAMES) break; s.delete(n); }
    trim.run(ws, port, ws, port);
  }
}

/** The workspace is gone: forget every name it set. */
export function forgetNames(ws: string) {
  for (const k of cache.keys()) if (k.startsWith(`${ws}:`)) cache.delete(k);
  return Number(deleteWs.run(ws).changes);
}

/** Names of workspaces that no longer exist (startup sweep). */
export function forgetOrphanNames() {
  cache.clear();
  return Number(db.prepare('DELETE FROM preview_cookies WHERE ws NOT IN (SELECT id FROM workspaces)').run().changes);
}

// TEMPORARY (1.1.1 only, remove in the next release): until 1.1.0 previews renamed every cookie to
// rvp_<name>. Browsers still hold those, so rvp_<name> (and __Host-rvp_<name>) is passed on as <name>,
// unless the browser also sent <name> itself (a newer cookie, set since this release).
const LEGACY_PREFIX = 'rvp_';

/** The visitor's Cookie header, with parent-domain cookies the preview didn't set left out (or none). */
export function inboundCookies(header: string | string[] | undefined, known: Set<string>): string | undefined {
  const raw = Array.isArray(header) ? header.join('; ') : header;
  if (!raw) return undefined;
  const plain: [string, string][] = [];
  const legacy: [string, string][] = [];
  for (const part of raw.split(';')) {
    const pair = part.trim();
    const eq = pair.indexOf('=');
    if (eq < 1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1);
    const special = SPECIAL.exec(name)?.[1] ?? '';
    if (name.slice(special.length).startsWith(LEGACY_PREFIX)) {
      legacy.push([special + name.slice(special.length + LEGACY_PREFIX.length), value]);
      continue;
    }
    if (isKmerHostingCookie(name)) continue;
    if (known.has(name) || !isParentDomainCookie(name)) plain.push([name, value]);
  }
  const have = new Set(plain.map(([n]) => n));
  for (const [n, v] of legacy) if (n && !have.has(n) && !isKmerHostingCookie(n)) { plain.push([n, v]); have.add(n); }
  return plain.length ? plain.map(([n, v]) => `${n}=${v}`).join('; ') : undefined;
}

/** One Set-Cookie from the dev server, made host-only (name kept); null drops it. */
export function outboundCookie(line: string): { header: string; name: string } | null {
  const [pair, ...attrs] = line.split(';');
  const eq = pair.indexOf('=');
  if (eq < 1) return null;
  const name = pair.slice(0, eq).trim();
  if (!name || isKmerHostingCookie(name)) return null; // KmerHosting's names are never set by a preview
  const hasDomain = attrs.some(a => /^\s*domain\s*=/i.test(a));
  if (SPECIAL.test(name) && hasDomain) return null; // a __Host-/__Secure- cookie aimed at another domain: refuse it
  const kept = attrs.filter(a => !/^\s*domain\s*=/i.test(a)).map(a => a.trim()).filter(Boolean);
  return { header: [`${name}=${pair.slice(eq + 1).trim()}`, ...kept].join('; '), name };
}
