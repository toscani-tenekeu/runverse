// Load test for the fair-sharing limits (waiting room, per-visitor caps, rate limits, abuse controls).
// Run it against a test stack whose nginx trusts CF-Connecting-IP from the host (RUNVERSE_REAL_IP=cloudflare),
// so each simulated visitor can have its own address:
//
//   docker run --rm --network host -v "$PWD/scripts/loadtest:/t" node:24-alpine \
//     node /t/loadtest.mjs http://127.0.0.1:8093 --clients 200 --minutes 10
//
// Never against production: it creates hundreds of workspaces (and deletes them at the end).
const BASE = process.argv[2] ?? 'http://127.0.0.1:8093';
const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const CLIENTS = Number(arg('clients', 200));
const MINUTES = Number(arg('minutes', 10));
const RAMP_S = Number(arg('ramp', 180));
const TEMPLATES = (arg('templates', 'blank,node,python,php,blank,node,python,react')).split(',');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(0).padStart(4) + 's';
const log = (...a) => console.log(elapsed(), ...a);
const stats = { status: {}, lat: {}, queueWaits: [], maxPosition: 0, runningMax: 0, starts: 0, queued: 0, errors: [] };
const count = (k, code) => { stats.status[k] ??= {}; stats.status[k][code] = (stats.status[k][code] ?? 0) + 1; };
const lat = (k, ms) => { (stats.lat[k] ??= []).push(ms); };
const pct = (a, q) => { if (!a?.length) return '-'; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
const created = []; // {id, token, ip}

async function call(kind, ip, method, path, { body, raw, token, browser, headers = {} } = {}) {
  const s = Date.now();
  try {
    const r = await fetch(BASE + path, {
      method,
      headers: {
        'cf-connecting-ip': ip, ...(browser ? { 'x-rv-browser': browser } : {}),
        ...(token ? { 'x-workspace-token': token } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers,
      },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    count(kind, r.status); lat(kind, Date.now() - s);
    return { status: r.status, data };
  } catch (e) {
    count(kind, 'ERR'); stats.errors.push(`${kind}: ${e.message}`);
    return { status: 0, data: null };
  }
}

const ipOf = i => `198.18.${Math.floor(i / 250)}.${(i % 250) + 1}`; // benchmarking range (RFC 2544)
const browserOf = i => `loadtestbrowser${String(i).padStart(6, '0')}`;
const PY = { language: 'python', files: [{ name: 'main.py', content: 'print(sum(range(100000)))' }], stdin: '' };

// ---- A normal visitor: makes a project, starts it (maybe waits in line), works a while, leaves. ----
async function visitor(i) {
  const ip = ipOf(i), browser = browserOf(i);
  await sleep(Math.random() * RAMP_S * 1000);
  // A few snippet runs first, like someone trying the editor.
  for (let k = 0; k < 2; k++) await call('run', ip, 'POST', '/api/run', { body: PY, browser });
  const template = TEMPLATES[i % TEMPLATES.length];
  const c = await call('create', ip, 'POST', '/api/workspaces', { body: { template, expiresIn: '1d' }, browser });
  if (c.status !== 201) return;
  const { id, deleteToken: token } = c.data;
  created.push({ id, token, ip });
  const asked = Date.now();
  let r = await call('start', ip, 'POST', `/api/workspaces/${id}/start`, { token, browser });
  if (r.status === 202) {
    stats.queued++;
    stats.maxPosition = Math.max(stats.maxPosition, r.data.position);
    // Poll like the editor does, until the slot comes.
    while (true) {
      await sleep(3000);
      const q = await call('queue', ip, 'GET', `/api/workspaces/${id}/queue`, { token, browser });
      if (q.data?.running) break;
      if (q.status === 200 && !q.data?.queued) return;
      if (q.data?.position) stats.maxPosition = Math.max(stats.maxPosition, q.data.position);
      if (Date.now() - t0 > MINUTES * 60_000) return;
    }
    stats.queueWaits.push(Date.now() - asked);
  } else if (r.status !== 200) return;
  stats.starts++;
  // Work for 1-3 minutes: heartbeats (active), a file save, a run now and then.
  const until = Date.now() + 60_000 + Math.random() * 120_000;
  while (Date.now() < until) {
    await call('heartbeat', ip, 'POST', `/api/workspaces/${id}/heartbeat`, { token, browser });
    await call('file', ip, 'PUT', `/api/workspaces/${id}/file?path=notes.txt`, { token, browser, headers: { 'content-type': 'application/octet-stream' }, raw: `saved at ${Date.now()}\n` });
    if (Math.random() < 0.3) await call('run', ip, 'POST', '/api/run', { body: PY, browser });
    await sleep(15_000);
  }
  // Half stop their project, half just walk away (the idle timeout frees the slot).
  if (i % 2) await call('stop', ip, 'POST', `/api/workspaces/${id}/stop`, { token, browser });
}

// ---- Abusers ----
async function hammer() {
  // One address firing as fast as it can at run and create.
  const ip = '203.0.113.66';
  const end = Date.now() + 60_000;
  let n = 0;
  await sleep(30_000);
  while (Date.now() < end) {
    await Promise.all(Array.from({ length: 10 }, () => call('hammer-run', ip, 'POST', '/api/run', { body: PY })));
    await call('hammer-create', ip, 'POST', '/api/workspaces', { body: { template: 'blank' } });
    n += 11;
  }
  log(`hammer: ${n} requests in 60 s`, JSON.stringify(stats.status['hammer-run']), JSON.stringify(stats.status['hammer-create']));
}

async function greedy() {
  // One address with many browser ids: tries to own 15 projects and run 5 at once.
  const ip = '203.0.113.77';
  const mine = [];
  for (let k = 0; k < 15; k++) {
    const c = await call('greedy-create', ip, 'POST', '/api/workspaces', { body: { template: 'blank' }, browser: `greedybrowser${String(k).padStart(6, '0')}` });
    if (c.status === 201) { mine.push(c.data); created.push({ id: c.data.id, token: c.data.deleteToken, ip }); }
    await sleep(21_000); // under the create rate, so only the "10 projects" cap stops it
    if (mine.length >= 5 && k === 5) {
      const res = [];
      for (const w of mine.slice(0, 5)) res.push((await call('greedy-start', ip, 'POST', `/api/workspaces/${w.id}/start`, { token: w.deleteToken })).status);
      log(`greedy: starting 5 projects from one address -> ${res.join(' ')}`);
    }
  }
  log(`greedy: created ${mine.length} of 15 (cap 10)`, JSON.stringify(stats.status['greedy-create']));
}

async function miner() {
  // A workspace burning all its CPU: should be throttled, then stopped and flagged.
  const ip = '203.0.113.99';
  const c = await call('miner', ip, 'POST', '/api/workspaces', { body: { template: 'node' } });
  if (c.status !== 201) { log('miner: create failed', c.status); return; }
  const { id, deleteToken: token } = c.data;
  created.push({ id, token, ip });
  let r = await call('miner', ip, 'POST', `/api/workspaces/${id}/start`, { token });
  while (r.status === 202) { await sleep(3000); r = await call('miner', ip, 'GET', `/api/workspaces/${id}/queue`, { token }); if (r.data?.running) break; }
  log(`miner: ${id} running, starting a CPU loop`);
  // A busy loop on every core it can get, started as the project's dev server (like a user would).
  await call('miner', ip, 'PUT', `/api/workspaces/${id}/file?path=mine.js`, { token, headers: { 'content-type': 'application/octet-stream' }, raw: 'for (;;) { Math.sqrt(Math.random()); }\n' });
  await call('miner', ip, 'PUT', `/api/workspaces/${id}/dev`, { token, body: { autostart: false, command: 'node mine.js' } });
  const d = await call('miner', ip, 'POST', `/api/workspaces/${id}/dev/start`, { token });
  log(`miner: dev server start -> ${d.status}`);
  // Keep it "active" so the idle timeout doesn't get it first.
  const end = Date.now() + 9 * 60_000;
  while (Date.now() < end) {
    const h = await call('miner', ip, 'POST', `/api/workspaces/${id}/heartbeat`, { token });
    if (h.data && h.data.running === false) { log(`miner: ${id} was stopped by the server after ${elapsed()}`); break; }
    await sleep(15_000);
  }
  const again = await call('miner', ip, 'POST', `/api/workspaces/${id}/start`, { token });
  log(`miner: restart attempt -> ${again.status} ${again.data?.message ?? ''}`);
}

// ---- A probe: is the site still responsive for everyone else? ----
let probing = true;
async function probe() {
  while (probing) {
    await call('probe-health', '192.0.2.1', 'GET', '/api/health');
    await call('probe-languages', '192.0.2.1', 'GET', '/api/languages');
    await sleep(1000);
  }
}
async function watch() {
  while (probing) {
    const r = await fetch(BASE + '/api/limits', { headers: { 'cf-connecting-ip': '192.0.2.2' } }).then(r => r.json()).catch(() => null);
    const q = created.length;
    log(`created=${q} starts=${stats.starts} queued=${stats.queued} maxPos=${stats.maxPosition} idleLimit=${r?.idleMinutes}m runs=${JSON.stringify(stats.status.run ?? {})}`);
    await sleep(30_000);
  }
}

const p = probe(), w = watch();
await Promise.all([
  ...Array.from({ length: CLIENTS }, (_, i) => visitor(i)),
  ...(process.argv.includes('--no-abuse') ? [] : [hammer(), greedy(), miner()]),
]);
probing = false;
await Promise.all([p, w]);

console.log('\n==== results ====');
for (const [k, v] of Object.entries(stats.status)) {
  console.log(`${k.padEnd(18)} ${JSON.stringify(v).padEnd(50)} p50=${pct(stats.lat[k], 0.5)}ms p95=${pct(stats.lat[k], 0.95)}ms p99=${pct(stats.lat[k], 0.99)}ms`);
}
console.log(`queued starts: ${stats.queued}, max position: ${stats.maxPosition}, wait p50=${Math.round(pct(stats.queueWaits, 0.5) / 1000)}s p95=${Math.round(pct(stats.queueWaits, 0.95) / 1000)}s max=${Math.round(Math.max(0, ...stats.queueWaits) / 1000)}s, started: ${stats.starts}`);
if (stats.errors.length) console.log('errors (first 10):', stats.errors.slice(0, 10));

// Clean up.
if (!process.argv.includes('--keep')) {
  let n = 0;
  for (const c of created) { const r = await call('cleanup', c.ip, 'DELETE', `/api/workspaces/${c.id}`, { token: c.token }); if (r.status === 204) n++; }
  console.log(`deleted ${n} of ${created.length} workspaces`);
}
