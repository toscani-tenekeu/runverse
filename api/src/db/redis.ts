// Redis: key browser, type-aware values, TTL, and a command console.
import { fail } from './errors.js';
import { withTimeout } from './clients.js';

type Client = { sendCommand(args: string[]): Promise<unknown> };
const MAX_ITEMS = 1000;
const MAX_STRING = 1024 * 1024;

const cmd = (r: Client, args: (string | number)[], ms?: number) => withTimeout(r.sendCommand(args.map(String)), ms, 'The command');
const str = (v: unknown) => (v === null || v === undefined ? null : Buffer.isBuffer(v) ? v.toString() : String(v));

export async function scan(r: Client, o: { pattern?: string; cursor?: string; type?: string; count?: number }) {
  const args: (string | number)[] = ['SCAN', o.cursor || '0', 'MATCH', o.pattern || '*', 'COUNT', Math.min(o.count ?? 500, 5000)];
  if (o.type) args.push('TYPE', o.type);
  // A few rounds, so a sparse match still returns something per call.
  let cursor = o.cursor || '0';
  const keys: string[] = [];
  for (let round = 0; round < 10; round++) {
    args[1] = cursor;
    const [next, batch] = (await cmd(r, args)) as [string, string[]];
    keys.push(...batch.map(String));
    cursor = String(next);
    if (cursor === '0' || keys.length >= 200) break;
  }
  const meta = await Promise.all(keys.map(async k => {
    const [type, ttl] = await Promise.all([cmd(r, ['TYPE', k]), cmd(r, ['PTTL', k])]);
    return { key: k, type: String(type), ttlMs: Number(ttl) };
  }));
  meta.sort((a, b) => a.key.localeCompare(b.key));
  return { keys: meta, cursor, done: cursor === '0', dbsize: Number(await cmd(r, ['DBSIZE'])) };
}

export async function get(r: Client, key: string) {
  const type = String(await cmd(r, ['TYPE', key]));
  if (type === 'none') fail('That key does not exist (it may have expired).', 404);
  const ttlMs = Number(await cmd(r, ['PTTL', key]));
  let value: unknown, length: number;
  switch (type) {
    case 'string': {
      length = Number(await cmd(r, ['STRLEN', key]));
      value = length > MAX_STRING ? str(await cmd(r, ['GETRANGE', key, 0, MAX_STRING - 1])) : str(await cmd(r, ['GET', key]));
      break;
    }
    case 'hash': {
      length = Number(await cmd(r, ['HLEN', key]));
      const [, flat] = (await cmd(r, ['HSCAN', key, 0, 'COUNT', MAX_ITEMS])) as [string, string[]];
      const pairs: [string, string][] = [];
      for (let i = 0; i < flat.length; i += 2) pairs.push([String(flat[i]), String(flat[i + 1])]);
      value = pairs.slice(0, MAX_ITEMS);
      break;
    }
    case 'list':
      length = Number(await cmd(r, ['LLEN', key]));
      value = ((await cmd(r, ['LRANGE', key, 0, MAX_ITEMS - 1])) as string[]).map(String);
      break;
    case 'set': {
      length = Number(await cmd(r, ['SCARD', key]));
      const [, members] = (await cmd(r, ['SSCAN', key, 0, 'COUNT', MAX_ITEMS])) as [string, string[]];
      value = members.map(String).sort().slice(0, MAX_ITEMS);
      break;
    }
    case 'zset': {
      length = Number(await cmd(r, ['ZCARD', key]));
      const flat = (await cmd(r, ['ZRANGE', key, 0, MAX_ITEMS - 1, 'WITHSCORES'])) as unknown[];
      const pairs: [string, number][] = [];
      // RESP3 answers [[member, score], …]; RESP2 a flat list.
      if (Array.isArray(flat[0])) for (const [m, sc] of flat as [unknown, unknown][]) pairs.push([String(m), Number(sc)]);
      else for (let i = 0; i < flat.length; i += 2) pairs.push([String(flat[i]), Number(flat[i + 1])]);
      value = pairs;
      break;
    }
    case 'stream':
      length = Number(await cmd(r, ['XLEN', key]));
      value = ((await cmd(r, ['XREVRANGE', key, '+', '-', 'COUNT', 100])) as [string, string[]][]).map(([id, f]) => ({ id: String(id), fields: f.map(String) }));
      break;
    default:
      length = 0; value = null;
  }
  return { key, type, ttlMs, length, value, truncated: Array.isArray(value) ? value.length < length : typeof value === 'string' && length > MAX_STRING };
}

/** Writes a whole value (replacing the key) inside MULTI, then applies the TTL. */
export async function set(r: Client, o: { key: string; type: string; value: unknown; ttlSeconds?: number | null; create?: boolean }) {
  const { key, type, value } = o;
  if (!key) fail('Give the key a name.');
  if (o.create && Number(await cmd(r, ['EXISTS', key]))) fail(`${key} already exists.`, 409);
  const ops: (string | number)[][] = [['DEL', key]];
  const arr = (v: unknown) => (Array.isArray(v) ? v : fail('The value must be a list.'));
  switch (type) {
    case 'string': ops.push(['SET', key, String(value ?? '')]); break;
    case 'hash': {
      const pairs = arr(value) as [string, string][];
      if (!pairs.length) fail('A hash needs at least one field.');
      ops.push(['HSET', key, ...pairs.flatMap(([f, v]) => [String(f), String(v)])]);
      break;
    }
    case 'list': { const items = arr(value) as string[]; if (!items.length) fail('A list needs at least one item.'); ops.push(['RPUSH', key, ...items.map(String)]); break; }
    case 'set': { const items = arr(value) as string[]; if (!items.length) fail('A set needs at least one member.'); ops.push(['SADD', key, ...items.map(String)]); break; }
    case 'zset': {
      const pairs = arr(value) as [string, number][];
      if (!pairs.length) fail('A sorted set needs at least one member.');
      if (pairs.some(([, s]) => !Number.isFinite(Number(s)))) fail('Scores must be numbers.');
      ops.push(['ZADD', key, ...pairs.flatMap(([m, s]) => [String(s), String(m)])]);
      break;
    }
    default: fail(`Editing ${type} values is not supported.`);
  }
  // Keep the current TTL unless a new one is given.
  const keepTtl = o.ttlSeconds === undefined ? Number(await cmd(r, ['PTTL', key])) : null;
  // MULTI through the client's own transaction, so other requests on the shared connection can't interleave.
  const m = (r as unknown as { multi(): { addCommand(args: string[]): unknown; exec(): Promise<unknown> } }).multi();
  for (const op of ops) m.addCommand(op.map(String));
  if (o.ttlSeconds) m.addCommand(['EXPIRE', key, String(Math.round(o.ttlSeconds))]);
  else if (keepTtl && keepTtl > 0) m.addCommand(['PEXPIRE', key, String(keepTtl)]);
  await withTimeout(m.exec(), undefined, 'The change');
}

export async function ttl(r: Client, key: string, seconds: number | null) {
  if (seconds === null || seconds <= 0) return cmd(r, ['PERSIST', key]);
  return cmd(r, ['EXPIRE', key, Math.round(seconds)]);
}

export async function rename(r: Client, key: string, to: string) {
  if (!to) fail('Give the new name.');
  if (!Number(await cmd(r, ['RENAMENX', key, to]))) fail(`${to} already exists.`, 409);
}

export async function del(r: Client, keys: string[]) {
  if (!keys.length) fail('Pick keys to delete.');
  return Number(await cmd(r, ['DEL', ...keys]));
}

/** Splits a command line like redis-cli does: spaces separate, quotes group. */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = '', q: string | null = null, any = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\' && q === '"' && i + 1 < line.length) { const n = line[++i]; cur += n === 'n' ? '\n' : n === 't' ? '\t' : n; continue; }
      if (c === q) { q = null; continue; }
      cur += c;
    } else if (c === '"' || c === "'") { q = c; any = true; } else if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ''; any = false; } else cur += c;
  }
  if (q) fail('A quote is not closed.');
  if (cur || any) out.push(cur);
  return out;
}

// Commands that block the connection, change who can log in, or reach outside the database.
const REFUSED = new Set(['SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE', 'MONITOR', 'SYNC', 'PSYNC', 'SHUTDOWN', 'DEBUG', 'REPLICAOF', 'SLAVEOF', 'MODULE', 'ACL', 'MIGRATE', 'FAILOVER', 'CLUSTER', 'BGREWRITEAOF', 'SAVE', 'QUIT', 'SELECT', 'HELLO', 'AUTH', 'RESET', 'WAIT', 'WAITAOF', 'MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH']);
const BLOCKING = /^(BLPOP|BRPOP|BLMOVE|BRPOPLPUSH|BZPOPMIN|BZPOPMAX|BLMPOP|BZMPOP|XREAD|XREADGROUP)$/;

export async function console_(r: Client, line: string) {
  const args = tokenize(line.trim());
  if (!args.length) fail('Type a command, e.g. INFO or GET mykey.');
  const name = args[0].toUpperCase();
  if (REFUSED.has(name)) fail(`${name} is not available in the panel console${name === 'SELECT' ? ' (pick the database above instead)' : ''}.`, 403);
  if (name === 'CONFIG' && !['GET', 'HELP'].includes((args[1] ?? '').toUpperCase())) fail('Only CONFIG GET is available from the panel.', 403);
  if (name === 'CLIENT' && /^(KILL|PAUSE|NO-EVICT|NO-TOUCH|REPLY)$/i.test(args[1] ?? '')) fail(`CLIENT ${args[1]} is not available from the panel.`, 403);
  if (BLOCKING.test(name) && !args.some(a => a.toUpperCase() === 'BLOCK') && !['XREAD', 'XREADGROUP'].includes(name)) {
    // Blocking pops with timeout 0 would wait forever: cap them.
    const last = Number(args[args.length - 1]);
    if (!last || last > 5) args[args.length - 1] = '5';
  }
  const started = Date.now();
  const reply = await cmd(r, args);
  return { reply: plain(reply), ms: Date.now() - started };
}

function plain(v: unknown): unknown {
  if (Buffer.isBuffer(v)) return v.toString();
  if (Array.isArray(v)) return v.map(plain);
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [String(k), plain(x)]));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

export async function info(r: Client, section?: string) {
  const text = String(await cmd(r, section ? ['INFO', section] : ['INFO']));
  const out: Record<string, Record<string, string>> = {};
  let cur = 'server';
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('# ')) { cur = line.slice(2).toLowerCase(); out[cur] = {}; continue; }
    const at = line.indexOf(':');
    if (at > 0) (out[cur] ??= {})[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}
