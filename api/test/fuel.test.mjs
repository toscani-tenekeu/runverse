// Compute Fuel top-ups against a mocked KmerHosting. The mock follows the live charge-request API
// (KmerHosting/api src/charges.ts): UUID ids, approval page /pay/?request=<id>, 201 then 200 for the same
// Idempotency-Key, errors as { error: { code, message, request_id } }, and the same checks on the body. Run: npm test
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, beforeEach, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { fuelConfig } from '../dist/fuel/config.js';
import { registerFuel } from '../dist/fuel/index.js';
import { kmerhosting } from '../dist/fuel/kmerhosting.js';
import { openLedger } from '../dist/fuel/ledger.js';
import { topups } from '../dist/fuel/topup.js';
import { meter } from '../dist/fuel/meter.js';
import { PLANS, addMonth, fuelMilli } from '../dist/fuel/plans.js';
import { hosted, FuelEmptyError } from '../dist/hosted.js';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const KEY = 'kh_live_test_server_key';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETURN_URL = 'http://localhost:8085/api/fuel';
const quiet = { warn() {}, error() {} };

let mock; // what the fake KmerHosting knows and has seen
beforeEach(() => {
  mock = { charges: new Map(), byKey: new Map(), requests: [], revoked: [], account: ALICE, createStatus: 201, approval: null };
});

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', d => (raw += d));
  req.on('end', () => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    mock.requests.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
    if (req.url === '/oauth/token') return send(200, { access_token: 'kh_oauth_test', token_type: 'Bearer' });
    if (req.url === '/oauth/revoke') { mock.revoked.push(new URLSearchParams(raw).get('token')); return send(200, {}); }
    if (req.url === '/v1/account') return send(200, { data: { id: mock.account, email: 'a@example.com', status: 'active' } });
    const fail = (status, code) => send(status, { error: { code, message: code, request_id: randomUUID() } });
    if (req.headers.authorization !== `Bearer ${KEY}`) return fail(401, 'invalid_api_key');
    if (req.method === 'POST' && req.url === '/v1/charge-requests') {
      if (mock.createStatus >= 400) return fail(mock.createStatus, 'merchant_inactive');
      const idem = req.headers['idempotency-key'];
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idem ?? '')) return fail(400, 'idempotency_key_required');
      const b = JSON.parse(raw);
      if (!UUID.test(b.customer_id)) return fail(400, 'invalid_customer_id');
      if (!Number.isSafeInteger(b.amount_micros) || b.amount_micros <= 0 || b.amount_micros % 10_000) return fail(400, 'invalid_amount');
      if (b.currency !== 'USD') return fail(400, 'unsupported_currency');
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(b.reference)) return fail(400, 'invalid_reference');
      if (typeof b.description !== 'string' || !b.description || b.description.length > 200) return fail(400, 'invalid_description');
      if (b.return_url !== RETURN_URL) return fail(400, 'return_url_not_allowed');
      const created = !mock.byKey.has(idem);
      if (created) {
        const id = randomUUID();
        mock.charges.set(id, {
          id, status: 'pending', customer_id: b.customer_id, amount_micros: b.amount_micros, currency: b.currency, reference: b.reference,
          description: b.description, return_url: b.return_url, refunded_amount_micros: 0,
          approval_url: mock.approval ?? `${base}/pay/?request=${id}`,
        });
        mock.byKey.set(idem, id);
      }
      return send(created ? 201 : 200, { data: mock.charges.get(mock.byKey.get(idem)), request_id: randomUUID() });
    }
    const found = mock.charges.get(req.url.split('/').pop());
    return found ? send(200, { data: found, request_id: randomUUID() }) : fail(404, 'charge_request_not_found');
  });
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const env = {
  FUEL_TOPUPS: 'true', FUEL_PUBLIC_URL: 'http://localhost:8085', FUEL_KH_CLIENT_ID: 'kh_client_test', FUEL_KH_API_KEY: KEY,
  FUEL_KH_API_URL: base, FUEL_KH_OAUTH_URL: `${base}/oauth`, FUEL_KH_AUTHORIZE_URL: `${base}/oauth/authorize`,
};
const ORIGIN = 'http://localhost:8085';
const M = 1000; // milli per fuel
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);

function service() {
  const config = fuelConfig(env);
  const ledger = openLedger(new DatabaseSync(':memory:'));
  return { ledger, orders: topups(config, ledger, kmerhosting(config), quiet) };
}
const onlyCharge = () => { assert.equal(mock.charges.size, 1); return [...mock.charges.values()][0]; };
const lastCharge = () => [...mock.charges.values()].at(-1);
const PACK = { kind: 'topup', priceMicros: 3_000_000, fuel: 4000 };
const planSpec = (plan, purpose = 'start', forPeriod = null) => ({ kind: 'plan', priceMicros: PLANS[plan].priceMicros, fuel: 0, plan, purpose, forPeriod });

// A test database with the tables the rest of the API makes (links and workspaces).
function testDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE snippets (id TEXT PRIMARY KEY, language TEXT, files TEXT, stdin TEXT, created_at INTEGER, folders TEXT, expires_at INTEGER, delete_token TEXT, kind TEXT)`);
  db.exec(`CREATE TABLE workspaces (id TEXT PRIMARY KEY, template TEXT NOT NULL, net INTEGER NOT NULL UNIQUE, created_at INTEGER NOT NULL)`);
  return db;
}
const addWorkspace = (db, id, n) => {
  db.prepare(`INSERT INTO snippets VALUES (?, 'node', '[]', '', 0, '[]', ?, ?, 'workspace')`).run(id, Date.now() + DAY, `tok-${id}`);
  db.prepare('INSERT INTO workspaces VALUES (?, ?, ?, 0)').run(id, 'node', n);
};

// ---------------------------------------------------------------- configuration

test('off by default; asked for but incomplete is refused', () => {
  assert.equal(fuelConfig({}), null);
  assert.equal(fuelConfig({ ...env, FUEL_TOPUPS: 'false' }), null);
  assert.ok(fuelConfig({ ...env, FUEL_TOPUPS: '', HOSTED_PLANS: 'true' }));
  assert.throws(() => fuelConfig({ ...env, FUEL_KH_API_KEY: '' }), /FUEL_KH_API_KEY/);
  assert.throws(() => fuelConfig({ ...env, FUEL_KH_API_URL: 'http://example.com' }), /https/);
  assert.throws(() => fuelConfig({ ...env, FUEL_PACK_USD_MICROS: '-1' }), /FUEL_PACK_USD_MICROS/);
  const config = fuelConfig(env);
  assert.deepEqual([config.priceMicros, config.fuel, config.meterMs], [3_000_000, 4000, 60_000]);
});

test('off: no routes and no tables', async () => {
  const app = Fastify();
  const db = new DatabaseSync(':memory:');
  await registerFuel(app, db, {});
  assert.equal((await app.inject('/api/fuel')).statusCode, 404);
  assert.equal((await app.inject('/api/account')).statusCode, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, 0);
  await app.close();
});

// ---------------------------------------------------------------- ledger math

test('formula: vCPU-minutes + 20 x GB-hours + 50 x GB sent', () => {
  // The pricing page's example: 1 h of a 1 GB project with a 256 MB database, 9 vCPU-min, 20 MB sent = 35.
  assert.equal(fuelMilli({ cpuMs: 9 * 60_000, memMbMs: (1024 + 256) * 3_600_000, egressBytes: 20e6 }), 35 * M);
  assert.equal(fuelMilli({ cpuMs: 600, memMbMs: 0, egressBytes: 0 }), 10, '0.6 s of processor time is 0.01');
  assert.equal(fuelMilli({ cpuMs: 0, memMbMs: 0, egressBytes: 0 }), 0);
});

test('allowance first, then bought fuel; never below zero; a ref is never charged twice', () => {
  const { ledger } = service();
  ledger.ensureAccount(ALICE, 'a@example.com', T0);
  assert.deepEqual(ledger.balances(ALICE, T0), { allowance: 50 * M, bought: 0, total: 50 * M });
  ledger.tx(() => ledger.addUsage(ALICE, 'x', { cpuMs: 0, memMbMs: 0, egressBytes: 0 }, 0, T0));
  // 4,000 bought (a paid top-up line), then burn 60: 50 from the allowance, 10 from bought.
  const o = ledger.openOrder(ALICE, 3_000_000, 4000); ledger.attachCharge(o.id, 'c1', 'https://x/pay');
  assert.equal(ledger.credit(o.id, T0), true);
  assert.equal(ledger.credit(o.id, T0), false, 'credited once');
  assert.deepEqual(ledger.burn(ALICE, 60 * M, 'use-1', T0), { taken: 60 * M, short: 0, left: 3990 * M });
  assert.deepEqual(ledger.burn(ALICE, 60 * M, 'use-1', T0), { taken: 0, short: 0, left: 3990 * M }, 'same ref');
  assert.deepEqual(ledger.balances(ALICE, T0), { allowance: 0, bought: 3990 * M, total: 3990 * M });
  const r = ledger.burn(ALICE, 5000 * M, 'use-2', T0);
  assert.deepEqual(r, { taken: 3990 * M, short: 1010 * M, left: 0 });
  assert.equal(ledger.balance(ALICE), 0);
  assert.throws(() => ledger.burn(ALICE, -5, 'use-3'));
});

test('daily refill at 00:00 UTC: Runverse 1 gets 50, the anonymous demo 20; leftovers expire, bought fuel stays', () => {
  const { ledger } = service();
  ledger.ensureAccount(ALICE, '', T0);
  ledger.ensureAccount('ip:abc', '', T0);
  assert.equal(ledger.balances('ip:abc', T0).total, 20 * M);
  ledger.burn(ALICE, 30 * M, 'a', T0);
  ledger.burn('ip:abc', 25 * M, 'b', T0);
  assert.equal(ledger.balances(ALICE, T0).total, 20 * M);
  assert.equal(ledger.balances('ip:abc', T0).total, 0, 'never below zero');
  const lateTonight = Date.UTC(2026, 11, 8, 23, 59, 59);
  assert.equal(ledger.balances(ALICE, lateTonight).total, 20 * M, 'same day');
  const midnight = Date.UTC(2026, 11, 9, 0, 0, 0);
  assert.equal(ledger.balances(ALICE, midnight).total, 50 * M, 'refilled to 50, not 70');
  assert.equal(ledger.balances('ip:abc', midnight).total, 20 * M);
  assert.equal(ledger.balances(ALICE, midnight + 1000).total, 50 * M, 'once per day');
});

test('anonymous data is kept 3 days at most', () => {
  const { ledger } = service();
  ledger.ensureAccount('ip:old', '', T0);
  ledger.burn('ip:old', 5 * M, 'x', T0);
  assert.ok(ledger.purgeAnon(T0 + 4 * DAY) > 0);
  assert.equal(ledger.account('ip:old', T0 + 4 * DAY), undefined);
});

// ---------------------------------------------------------------- subscriptions

async function pay(orders, ledger, account, spec, now = Date.now()) {
  await orders.start(account, spec);
  const c = lastCharge();
  c.status = 'paid';
  await orders.refresh(c.reference);
  return ledger.order(c.reference);
}

test('Runverse 2: paid start gives 9,000 for a month; renewal, grace and lapse back to Runverse 1', async () => {
  const { ledger, orders } = service();
  ledger.ensureAccount(ALICE, '');
  const before = Date.now();
  const o = await pay(orders, ledger, ALICE, planSpec('r2'));
  assert.equal(o.status, 'paid');
  assert.equal(lastCharge().amount_micros, 6_000_000);
  assert.equal(lastCharge().description, 'Runverse: Runverse 2, one month');
  let a = ledger.account(ALICE);
  assert.equal(a.plan, 'r2');
  assert.ok(a.period_start >= before && a.period_end === addMonth(a.period_start));
  assert.deepEqual(ledger.balances(ALICE), { allowance: 9000 * M, bought: 0, total: 9000 * M });
  assert.equal(ledger.credit(o.id), false, 'a paid plan is applied once');

  const end = a.period_end;
  assert.equal(ledger.renewable(a, end - 8 * DAY), false, 'renewal opens 7 days before');
  assert.equal(ledger.renewable(a, end - 6 * DAY), true);
  // Grace: the plan stays, no monthly fuel; bought fuel still works.
  assert.equal(ledger.account(ALICE, end + DAY).plan, 'r2');
  assert.deepEqual(ledger.balances(ALICE, end + DAY), { allowance: 0, bought: 0, total: 0 });
  assert.equal(ledger.renewable(ledger.account(ALICE, end + DAY), end + DAY), true);
  // Not paid within 3 days: Runverse 1 with its daily 50.
  a = ledger.account(ALICE, end + 3 * DAY + 1);
  assert.equal(a.plan, 'r1');
  assert.equal(a.period_end, null);
  assert.equal(ledger.balances(ALICE, end + 3 * DAY + 1).total, 50 * M);
});

test('renewal paid early starts the next month when this one ends; downgrade at renewal; cancel to Runverse 1', async () => {
  const { ledger, orders } = service();
  ledger.ensureAccount(ALICE, '');
  await pay(orders, ledger, ALICE, planSpec('r3'));
  let a = ledger.account(ALICE);
  const end = a.period_end;
  assert.equal(ledger.balances(ALICE).total, 45000 * M);
  // Switch to Runverse 2 at renewal: the renewal charges Runverse 2's price.
  assert.equal(ledger.setNextPlan(ALICE, 'r2'), true);
  await pay(orders, ledger, ALICE, planSpec('r2', 'renew', end));
  assert.equal(lastCharge().amount_micros, 6_000_000);
  a = ledger.account(ALICE);
  assert.equal(a.plan, 'r3', 'Runverse 3 until the month ends');
  assert.equal(a.prepaid_plan, 'r2');
  assert.equal(ledger.renewable(a), false, 'already paid');
  a = ledger.account(ALICE, end + 1);
  assert.deepEqual([a.plan, a.period_start, a.period_end, a.prepaid_plan], ['r2', end, addMonth(end), null]);
  assert.deepEqual(ledger.balances(ALICE, end + 1), { allowance: 9000 * M, bought: 0, total: 9000 * M }, 'the old allowance expired');
  // Cancel: back to Runverse 1 at the end of the month, no charge.
  ledger.setNextPlan(ALICE, 'r1', end + 2);
  assert.equal(ledger.account(ALICE, addMonth(end) - 1).plan, 'r2');
  assert.equal(ledger.account(ALICE, addMonth(end) + 1).plan, 'r1');
});

test('renewal paid during the grace period follows the old month; an upgrade starts a month now; a late renewal starts fresh', () => {
  const { ledger } = service();
  ledger.ensureAccount(ALICE, '', T0);
  const buy = (plan, purpose, forPeriod, at) => {
    const o = ledger.openOrder(ALICE, PLANS[plan].priceMicros, 0, { kind: 'plan', plan, purpose, forPeriod });
    ledger.attachCharge(o.id, `c-${o.id}`, 'https://pay.example/x');
    assert.equal(ledger.credit(o.id, at), true);
  };
  buy('r2', 'start', null, T0);
  let a = ledger.account(ALICE, T0);
  assert.deepEqual([a.plan, a.period_start, a.period_end], ['r2', T0, addMonth(T0)]);
  const end = a.period_end;
  buy('r2', 'renew', end, end + DAY); // paid during the grace period
  a = ledger.account(ALICE, end + DAY);
  assert.deepEqual([a.plan, a.period_start, a.period_end], ['r2', end, addMonth(end)]);
  assert.equal(ledger.balances(ALICE, end + DAY).allowance, 9000 * M);
  const mid = end + 10 * DAY;
  buy('r3', 'start', null, mid); // upgrade
  a = ledger.account(ALICE, mid);
  assert.deepEqual([a.plan, a.period_start, a.period_end], ['r3', mid, addMonth(mid)]);
  assert.equal(ledger.balances(ALICE, mid).allowance, 45000 * M);
  const late = addMonth(mid) + 5 * DAY;
  assert.equal(ledger.account(ALICE, late).plan, 'r1', 'lapsed after the grace period');
  buy('r3', 'renew', addMonth(mid), late); // the old renewal paid at last: a fresh month from now
  a = ledger.account(ALICE, late);
  assert.deepEqual([a.plan, a.period_start, a.period_end], ['r3', late, addMonth(late)]);
});

test('one open payment of each kind: a different plan while one waits is refused, nothing charged twice', async () => {
  const { ledger, orders } = service();
  ledger.ensureAccount(ALICE, '');
  await orders.start(ALICE, planSpec('r2'));
  await orders.start(ALICE, planSpec('r2'));
  assert.equal(mock.charges.size, 1);
  await assert.rejects(orders.start(ALICE, planSpec('r3')), /waiting for your approval/);
  await orders.start(ALICE, PACK); // a top-up is a different kind
  assert.equal(mock.charges.size, 2);
});

// ---------------------------------------------------------------- top-up orders (KmerHosting contract)

test('a paid top-up is credited once, at the server price', async () => {
  const { ledger, orders } = service();
  await orders.start(ALICE, PACK);
  const charge = onlyCharge();
  assert.equal(charge.amount_micros, 3_000_000);
  const sent = mock.requests.find(r => r.url === '/v1/charge-requests');
  assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
  assert.equal(sent.headers['idempotency-key'], `rv-fuel-${charge.reference}`);
  assert.deepEqual(JSON.parse(sent.body), {
    customer_id: ALICE, amount_micros: 3_000_000, currency: 'USD', reference: charge.reference,
    description: 'Runverse: 4,000 Compute Fuel', return_url: RETURN_URL,
  });
  await orders.refresh(charge.reference);
  assert.equal(ledger.balances(ALICE).bought, 0, 'nothing before it is paid');
  charge.status = 'paid';
  await Promise.all([orders.refresh(charge.reference), orders.refresh(charge.reference), orders.sweep()]);
  await orders.refresh(charge.reference);
  assert.equal(ledger.balances(ALICE).bought, 4000 * M);
  assert.equal(ledger.credit(charge.reference), false);
  assert.equal(ledger.order(charge.reference).status, 'paid');
});

test('a lost answer is retried with the same Idempotency-Key', async () => {
  const { ledger, orders } = service();
  mock.createStatus = 503;
  await assert.rejects(orders.start(ALICE, PACK), /Nothing was charged/);
  assert.equal(ledger.orders(ALICE)[0].status, 'creating');
  mock.createStatus = 201;
  await orders.sweep();
  const keys = mock.requests.filter(r => r.url === '/v1/charge-requests').map(r => r.headers['idempotency-key']);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(ledger.orders(ALICE)[0].status, 'pending');
});

test('a refused payment request (merchant switched off) fails the order and nothing is credited', async () => {
  const { ledger, orders } = service();
  mock.createStatus = 403;
  await assert.rejects(orders.start(ALICE, PACK), /not available/);
  assert.equal(ledger.orders(ALICE)[0].status, 'failed');
  assert.equal(ledger.balances(ALICE).bought, 0);
});

for (const [name, change] of [
  ['amount', { amount_micros: 1 }], ['currency', { currency: 'XAF' }], ['customer', { customer_id: BOB }], ['reference', { reference: 'other' }],
]) {
  test(`a "paid" answer with the wrong ${name} is not credited`, async () => {
    const { ledger, orders } = service();
    await orders.start(ALICE, planSpec('r2'));
    const charge = onlyCharge();
    const id = charge.reference;
    Object.assign(charge, change, { status: 'paid' });
    await orders.refresh(id);
    assert.equal(ledger.order(id).status, 'review');
    assert.equal(ledger.account(ALICE)?.plan ?? 'r1', 'r1', 'no plan given');
    assert.equal(ledger.balances(BOB).bought, 0);
  });
}

test('a cancelled order closes and a new one can be made', async () => {
  const { ledger, orders } = service();
  await orders.start(ALICE, PACK);
  onlyCharge().status = 'cancelled';
  await orders.start(ALICE, PACK);
  assert.equal(mock.charges.size, 2);
  assert.deepEqual(ledger.orders(ALICE).map(o => o.status).sort(), ['cancelled', 'pending']);
});

test('an approval address outside KmerHosting is never followed', async () => {
  const { orders } = service();
  mock.approval = 'https://evil.example/pay';
  await assert.rejects(orders.start(ALICE, PACK), /not available/);
});

// ---------------------------------------------------------------- metering

function fakeSource() {
  const s = { ws: [], containers: new Map(), rx: new Map() };
  return {
    s,
    running: async () => s.ws,
    containers: async ws => s.containers.get(ws) ?? [],
    bridgeRx: async ws => s.rx.get(ws) ?? null,
  };
}

test('metering: CPU, reserved memory and data sent; idempotent across a restart; empty tank detected', async () => {
  const { ledger } = service();
  ledger.ensureAccount(ALICE, '', T0);
  const src = fakeSource();
  const started = new Date(T0 - 7 * DAY).toISOString(); // running long before the first reading
  src.s.ws = ['ws000001'];
  src.s.containers.set('ws000001', [
    { id: 'cws', startedAt: started, cpuNs: 1e12, memoryBytes: 1024 * 1048576 },
    { id: 'cdb', startedAt: started, cpuNs: 5e11, memoryBytes: 256 * 1048576 },
  ]);
  src.s.rx.set('ws000001', 1_000_000_000);
  const owner = ws => (ws === 'ws000001' ? ALICE : null);
  let m = meter(ledger, src, owner, 60_000);
  let r = await m.tick(T0);
  assert.equal(r.charged.size, 0, 'the first reading is a baseline only');
  // One minute later: 30 s of CPU, 1.25 GB reserved for a minute, 20 MB sent by the bridge, 5 MB by the preview.
  src.s.containers.get('ws000001')[0].cpuNs += 20e9;
  src.s.containers.get('ws000001')[1].cpuNs += 10e9;
  src.s.rx.set('ws000001', 1_020_000_000);
  m.previewBytes('ws000001', 5_000_000);
  r = await m.tick(T0 + 60_000);
  const want = fuelMilli({ cpuMs: 30_000, memMbMs: 1280 * 60_000, egressBytes: 25e6 });
  assert.equal(want, 500 + 417 + 1250);
  assert.equal(r.charged.get(ALICE), want);
  assert.equal(ledger.balances(ALICE, T0 + 60_000).total, 50 * M - want);
  // A restarted API (new meter, same database) reading the same counters charges nothing more.
  m = meter(ledger, src, owner, 60_000);
  r = await m.tick(T0 + 60_000);
  assert.equal(r.charged.get(ALICE) ?? 0, 0);
  const u = ledger.usage(ALICE, '2026-12-01');
  assert.equal(u.length, 1);
  assert.deepEqual([u[0].ws, u[0].cpu_ms, u[0].egress_bytes, u[0].fuel_milli], ['ws000001', 30_000, 25e6, want]);
  // Lots of CPU: the tank runs dry and the account is reported empty.
  src.s.containers.get('ws000001')[0].cpuNs += 3600e9;
  r = await m.tick(T0 + 120_000);
  assert.ok(r.empty.has(ALICE));
  assert.equal(ledger.balances(ALICE, T0 + 120_000).total, 0);
  // A restarted container (new start time) counts from its start; a reset bridge counter from zero.
  src.s.containers.set('ws000001', [{ id: 'cws', startedAt: new Date(T0 + 150_000).toISOString(), cpuNs: 6e9, memoryBytes: 1024 * 1048576 }]);
  src.s.rx.set('ws000001', 1_000_000);
  r = await m.tick(T0 + 180_000);
  assert.equal(ledger.balances(ALICE, T0 + 180_000).total, 0, 'still empty the same day');
  const u2 = ledger.usage(ALICE, '2026-12-01')[0];
  assert.ok(u2.cpu_ms >= 30_000 + 3_600_000 + 6_000, 'the restarted container counted from its start');
});

// ---------------------------------------------------------------- the routes

async function signIn(app, next) {
  const login = await app.inject(`/api/fuel/login${next ? `?next=${encodeURIComponent(next)}` : ''}`);
  const to = new URL(login.headers.location);
  assert.equal(to.searchParams.get('scope'), 'account:read');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  const cookie = login.headers['set-cookie'].split(';')[0];
  const back = await app.inject({ url: `/api/fuel/callback?code=abc&state=${to.searchParams.get('state')}`, headers: { cookie } });
  assert.equal(back.statusCode, 303);
  const session = [back.headers['set-cookie']].flat().find(c => c.startsWith('rv_account='));
  assert.match(session, /HttpOnly/);
  assert.match(session, /SameSite=Lax/);
  assert.doesNotMatch(session, /Domain=/i, 'host-only: previews on other names never get it');
  return { cookie: session.split(';')[0], location: back.headers.location };
}

async function appWith(deps = {}) {
  const app = Fastify();
  const db = testDb();
  const src = fakeSource();
  const stopped = [];
  const ledger = await registerFuel(app, db, env, {
    source: src, stop: async ws => { stopped.push(ws); src.s.ws = src.s.ws.filter(x => x !== ws); },
    creatorKey: ws => (ws.startsWith('anon') ? '203.0.113.7' : null), ...deps,
  });
  return { app, db, ledger, src, stopped };
}
const form = (cookie, body = '', headers = {}) => ({ cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...headers });

test('sign in, choose Runverse 2, pay on KmerHosting, come back: plan, fuel, top-ups; the key never shows', async () => {
  const { app, ledger } = await appWith();
  assert.match((await app.inject('/api/account')).body, /Anonymous demo/);
  const pick = await app.inject('/api/account?plan=r2');
  assert.equal(pick.statusCode, 302, 'the pricing page link signs in first');
  const { cookie, location } = await signIn(app, '/api/account?plan=r2');
  assert.equal(location, '/api/account?plan=r2');
  assert.deepEqual(mock.revoked, ['kh_oauth_test'], 'the access token is not kept');
  assert.match((await app.inject({ url: location, headers: { cookie } })).body, /Choose Runverse 2\?/);

  // Runverse 1 cannot buy top-ups.
  const topup = await app.inject({ method: 'POST', url: '/api/fuel/topups', payload: 'x=1', headers: form(cookie) });
  assert.equal(topup.statusCode, 403);
  assert.equal(mock.charges.size, 0);

  const post = (payload, headers) => {
    const h = form(cookie, payload, headers);
    for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
    return app.inject({ method: 'POST', url: '/api/account/plan', payload, headers: h });
  };
  assert.equal((await post('plan=r2', { origin: undefined })).statusCode, 403, 'no Origin');
  assert.equal((await post('plan=r2', { origin: 'https://rv-abc-3000.host77.example.com' })).statusCode, 403, 'a preview');
  assert.equal(mock.charges.size, 0);
  const go = await post('plan=r2&price=1&amount_micros=1');
  assert.equal(go.statusCode, 303);
  assert.equal(go.headers.location, `${base}/pay/?request=${onlyCharge().id}`);
  assert.equal(onlyCharge().amount_micros, 6_000_000, 'the price is the server\'s');

  onlyCharge().status = 'paid';
  const back = await app.inject({ url: '/api/fuel', headers: { cookie } });
  assert.equal(back.headers.location, '/api/account');
  const page = await app.inject({ url: '/api/account', headers: { cookie } });
  assert.match(page.body, /<h2>Runverse 2<\/h2>/);
  assert.match(page.body, /9,000<\/p>/);
  assert.ok(!page.body.includes(KEY) && !JSON.stringify(page.headers).includes(KEY));
  assert.equal(ledger.account(ALICE).plan, 'r2');

  const me = await app.inject({ url: '/api/account/me', headers: { cookie } });
  assert.equal(me.json().plan.id, 'r2');
  assert.equal(me.json().fuel.total, 9000);

  const buy = await app.inject({ method: 'POST', url: '/api/fuel/topups', payload: 'x=1', headers: form(cookie) });
  assert.equal(buy.statusCode, 303);
  assert.equal(lastCharge().amount_micros, 3_000_000);
  await app.close();
});

test('forged state and cookies are refused; projects belong to their account', async () => {
  const { app, db, ledger } = await appWith();
  assert.equal((await app.inject('/api/fuel/callback?code=abc&state=x')).statusCode, 400);
  assert.equal((await app.inject('/api/account/projects')).statusCode, 401);
  mock.account = BOB;
  const { cookie } = await signIn(app);
  const [payload, signature] = cookie.slice('rv_account='.length).split('.');
  const forged = Buffer.from(Buffer.from(payload, 'base64url').toString().replace(BOB, ALICE)).toString('base64url');
  const page = await app.inject({ url: '/api/account', headers: { cookie: `rv_account=${forged}.${signature}` } });
  assert.match(page.body, /Sign in with KmerHosting/);

  addWorkspace(db, 'abcd2345', 1);
  addWorkspace(db, 'efgh2345', 2);
  ledger.addProject('abcd2345', BOB, '1x1');
  ledger.addProject('efgh2345', ALICE, '1x1');
  const list = (await app.inject({ url: '/api/account/projects', headers: { cookie } })).json().projects;
  assert.deepEqual(list.map(p => [p.id, p.token]), [['abcd2345', 'tok-abcd2345']], 'only Bob\'s project, with its key');
  const size = (id, s) => app.inject({ method: 'POST', url: `/api/account/projects/${id}/size`, payload: `size=${s}`, headers: form(cookie) });
  assert.equal((await size('efgh2345', '1x1')).statusCode, 404, 'not Bob\'s');
  assert.equal((await size('abcd2345', '2x4')).statusCode, 400, 'bigger than Runverse 1 allows');
  assert.equal((await size('abcd2345', '1x1')).statusCode, 303);
  await app.close();
});

test('hooks: plan limits and sizes; an empty tank pauses runs and starts; the anonymous demo has its own 20 per address', async () => {
  const { app, db, ledger } = await appWith();
  mock.account = ALICE;
  const { cookie } = await signIn(app);
  addWorkspace(db, 'mine2345', 3);
  const req = { headers: { cookie } };
  hosted.onCreated(req, 'mine2345');
  assert.equal(hosted.projectAccount('mine2345'), ALICE);
  assert.deepEqual(hosted.projectSpec('mine2345'), { cpus: 1, memoryMb: 1024, diskMb: 3072 });
  assert.deepEqual(hosted.dbSpec('mine2345'), { memoryMb: 256, diskMb: 512 });
  assert.equal(hosted.idleMs('mine2345', 10 * 60_000), 10 * 60_000, 'Runverse 1 gives way when busy');
  assert.equal(hosted.idleMs('mine2345', 60 * 60_000), 30 * 60_000);
  assert.deepEqual(hosted.accountLimits(ALICE), { kept: 10, running: 2, keptNow: 1, plan: 'Runverse 1' });
  assert.equal(hosted.keepsSlot('mine2345'), false);
  assert.equal(hosted.projectSpec('anon2345'), null, 'anonymous projects keep the install defaults');

  hosted.startGate('mine2345');
  ledger.burn(ALICE, ledger.balances(ALICE).total, 'drain');
  assert.throws(() => hosted.startGate('mine2345'), FuelEmptyError);
  assert.throws(() => hosted.runGate(req), e => e instanceof FuelEmptyError && /50 Compute Fuel for today are used up/.test(e.message));

  // Anonymous: 20 per day for the address (as nginx resolved it), IPv6 per /64.
  const from = ip => ({ headers: { 'x-rv-client-ip': ip }, raw: { headers: {}, socket: {} } });
  hosted.runGate(from('198.51.100.9'));
  hosted.chargeRun(from('198.51.100.9'), 60_000 * 25, 0); // 25 vCPU-minutes: more than the 20 there are
  assert.throws(() => hosted.runGate(from('198.51.100.9')), e => /anonymous demo's 20 Compute Fuel/.test(e.message) && /Sign in with KmerHosting/.test(e.message));
  hosted.chargeRun(from('2001:db8:1:2::1'), 60_000 * 25, 0);
  assert.throws(() => hosted.runGate(from('2001:db8:1:2:ffff::9')), FuelEmptyError, 'same /64');
  hosted.runGate(from('2001:db8:1:3::1'));
  hosted.runGate(from('198.51.100.10'));
  // An anonymous project is paid by the address that created it.
  hosted.startGate('anon0001'); // the creator's address, 203.0.113.7, still has its 20
  const ids = db.prepare('SELECT id FROM fuel_accounts').all().map(r => r.id).join(' ');
  assert.doesNotMatch(ids, /198\.51|2001:db8|203\.0/, 'no address in the clear');
  await app.close();
});

test('the meter stops an empty account\'s running projects and says why', async () => {
  const src = fakeSource();
  const app = Fastify();
  const db = testDb();
  addWorkspace(db, 'anon2345', 4);
  const stopped = [];
  await registerFuel(app, db, { ...env, FUEL_METER_SECONDS: '1' }, {
    source: src, stop: async ws => { stopped.push(ws); src.s.ws = []; }, creatorKey: () => '203.0.113.50',
  });
  src.s.ws = ['anon2345'];
  // Started half a second ago and already used 30 vCPU-minutes: more than the demo's 20.
  src.s.containers.set('anon2345', [{ id: 'c10', startedAt: new Date(Date.now() - 500).toISOString(), cpuNs: 30 * 60e9, memoryBytes: 2 << 30 }]);
  await new Promise(r => setTimeout(r, 1600));
  assert.deepEqual(stopped, ['anon2345']);
  assert.match(hosted.stoppedFor('anon2345'), /anonymous demo/);
  assert.throws(() => hosted.startGate('anon2345'), FuelEmptyError);
  await app.close();
});

test('the account pages keep the landing page\'s look; browsers get pages, programs get JSON', async () => {
  const { app } = await appWith();
  const res = await app.inject('/api/account');
  const landing = readFileSync(new URL('../../landing/index.html', import.meta.url), 'utf8');
  const tokens = css => css.slice(css.indexOf(':root{'), css.indexOf('}', css.indexOf(':root{'))).match(/--[a-z-]+:[^;]+/g);
  const own = tokens(res.body);
  for (const t of own) assert.ok(tokens(landing).includes(t), `${t} is not the landing page's`);
  assert.ok(own.length > 10);
  // The one script is the one the policy allows.
  const script = res.body.match(/<script[^>]*>[\s\S]*?<\/script>/g);
  assert.match(res.headers['cache-control'], /no-transform/);
  assert.equal(script.length, 1);
  const hash = createHash('sha256').update(script[0].replace(/^<script[^>]*>|<\/script>$/g, '')).digest('base64');
  assert.ok(res.headers['content-security-policy'].includes(`script-src 'sha256-${hash}';`));

  const post = accept => app.inject({ method: 'POST', url: '/api/account/renew', payload: '', headers: { origin: 'https://evil.example', accept, 'content-type': 'application/x-www-form-urlencoded' } });
  const page = await post('text/html,*/*');
  assert.equal(page.statusCode, 403);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /This request did not come from Runverse\./);
  assert.equal((await post('*/*')).json().message, 'This request did not come from Runverse.');
});
