// Compute Fuel top-ups against a mocked KmerHosting. The payment endpoints it mocks do not exist yet:
// they are the contract written at the top of src/fuel/kmerhosting.ts. Run: npm test
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, beforeEach, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { fuelConfig } from '../dist/fuel/config.js';
import { registerFuel } from '../dist/fuel/index.js';
import { kmerhosting } from '../dist/fuel/kmerhosting.js';
import { openLedger } from '../dist/fuel/ledger.js';
import { topups } from '../dist/fuel/topup.js';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const KEY = 'test-server-key';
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
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { code: 'invalid_api_key' } });
    if (req.method === 'POST' && req.url === '/v1/charge-requests') {
      if (mock.createStatus >= 400) return send(mock.createStatus, { error: { code: 'not_found' } });
      const idem = req.headers['idempotency-key'];
      if (!mock.byKey.has(idem)) {
        const b = JSON.parse(raw);
        const id = `chg_${mock.charges.size + 1}`;
        mock.charges.set(id, {
          id, status: 'pending', customer_id: b.customer_id, amount_micros: b.amount_micros, currency: b.currency, reference: b.reference,
          approval_url: mock.approval ?? `${base}/approve/${id}`,
        });
        mock.byKey.set(idem, id);
      }
      return send(201, { data: mock.charges.get(mock.byKey.get(idem)) });
    }
    const found = mock.charges.get(req.url.split('/').pop());
    return found ? send(200, { data: found }) : send(404, { error: { code: 'not_found' } });
  });
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const env = {
  FUEL_TOPUPS: 'true', FUEL_PUBLIC_URL: 'http://localhost:8085', FUEL_KH_CLIENT_ID: 'kh_client_test', FUEL_KH_API_KEY: KEY,
  FUEL_KH_API_URL: base, FUEL_KH_OAUTH_URL: `${base}/oauth`, FUEL_KH_AUTHORIZE_URL: `${base}/oauth/authorize`,
  FUEL_ALLOWED_ACCOUNTS: ALICE,
};

function service() {
  const config = fuelConfig(env);
  const ledger = openLedger(new DatabaseSync(':memory:'));
  return { ledger, orders: topups(config, ledger, kmerhosting(config), quiet) };
}
const onlyCharge = () => { assert.equal(mock.charges.size, 1); return [...mock.charges.values()][0]; };

test('off by default; asked for but incomplete is refused', () => {
  assert.equal(fuelConfig({}), null);
  assert.equal(fuelConfig({ ...env, FUEL_TOPUPS: 'false' }), null);
  assert.throws(() => fuelConfig({ ...env, FUEL_KH_API_KEY: '' }), /FUEL_KH_API_KEY/);
  assert.throws(() => fuelConfig({ ...env, FUEL_KH_API_URL: 'http://example.com' }), /https/);
  assert.throws(() => fuelConfig({ ...env, FUEL_PACK_USD_MICROS: '-1' }), /FUEL_PACK_USD_MICROS/);
  const config = fuelConfig(env);
  assert.deepEqual([config.priceMicros, config.fuel], [3_000_000, 4000]);
});

test('off: no routes and no tables', async () => {
  const app = Fastify();
  const db = new DatabaseSync(':memory:');
  await registerFuel(app, db, {});
  assert.equal((await app.inject('/api/fuel')).statusCode, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, 0);
  await app.close();
});

test('a paid order is credited once, at the server price', async () => {
  const { ledger, orders } = service();
  await orders.start(ALICE);
  const charge = onlyCharge();
  assert.equal(charge.amount_micros, 3_000_000);
  await orders.refresh(charge.reference);
  assert.equal(ledger.balance(ALICE), 0, 'nothing before it is paid');
  charge.status = 'paid';
  await Promise.all([orders.refresh(charge.reference), orders.refresh(charge.reference), orders.sweep()]);
  await orders.refresh(charge.reference);
  assert.equal(ledger.balance(ALICE), 4000 * 1000);
  assert.equal(ledger.credit(charge.reference), false);
  assert.equal(ledger.order(charge.reference).status, 'paid');
});

test('two clicks make one order and one payment request', async () => {
  const { ledger, orders } = service();
  await Promise.all([orders.start(ALICE), orders.start(ALICE)]);
  await orders.start(ALICE);
  onlyCharge();
  assert.equal(ledger.orders(ALICE).length, 1);
});

test('a lost answer is retried with the same Idempotency-Key', async () => {
  const { ledger, orders } = service();
  mock.createStatus = 503;
  await assert.rejects(orders.start(ALICE), /Nothing was charged/);
  assert.equal(ledger.orders(ALICE)[0].status, 'creating');
  mock.createStatus = 201;
  await orders.sweep();
  const keys = mock.requests.filter(r => r.url === '/v1/charge-requests').map(r => r.headers['idempotency-key']);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(ledger.orders(ALICE)[0].status, 'pending');
});

test('without the payment endpoint (today) the order fails and nothing is credited', async () => {
  const { ledger, orders } = service();
  mock.createStatus = 404;
  await assert.rejects(orders.start(ALICE), /not available/);
  assert.equal(ledger.orders(ALICE)[0].status, 'failed');
  assert.equal(ledger.balance(ALICE), 0);
});

for (const [name, change] of [
  ['amount', { amount_micros: 1 }], ['currency', { currency: 'XAF' }], ['customer', { customer_id: BOB }], ['reference', { reference: 'other' }],
]) {
  test(`a "paid" answer with the wrong ${name} is not credited`, async () => {
    const { ledger, orders } = service();
    await orders.start(ALICE);
    const charge = onlyCharge();
    const id = charge.reference;
    Object.assign(charge, change, { status: 'paid' });
    await orders.refresh(id);
    assert.equal(ledger.balance(ALICE), 0);
    assert.equal(ledger.balance(BOB), 0);
    assert.equal(ledger.order(id).status, 'review');
  });
}

test('a cancelled order closes and a new one can be made', async () => {
  const { ledger, orders } = service();
  await orders.start(ALICE);
  onlyCharge().status = 'cancelled';
  await orders.start(ALICE);
  assert.equal(mock.charges.size, 2);
  assert.deepEqual(ledger.orders(ALICE).map(o => o.status).sort(), ['cancelled', 'pending']);
});

test('an approval address outside KmerHosting is never followed', async () => {
  const { orders } = service();
  mock.approval = 'https://evil.example/pay';
  await assert.rejects(orders.start(ALICE), /not available/);
});

test('burning fuel: never below zero, never twice for the same use', async () => {
  const { ledger, orders } = service();
  await orders.start(ALICE);
  const charge = onlyCharge();
  charge.status = 'paid';
  await orders.refresh(charge.reference);
  assert.equal(ledger.burn(ALICE, 3_000_000, 'run-1'), true);
  assert.equal(ledger.burn(ALICE, 3_000_000, 'run-1'), true);
  assert.equal(ledger.balance(ALICE), 1_000_000);
  assert.equal(ledger.burn(ALICE, 1_000_001, 'run-2'), false);
  assert.equal(ledger.burn(BOB, 10, 'run-1'), false, 'another account cannot reuse a ref');
  assert.equal(ledger.burn(ALICE, 1_000_000, 'run-3'), true);
  assert.equal(ledger.balance(ALICE), 0);
  assert.throws(() => ledger.burn(ALICE, -5, 'run-4'));
});

async function signIn(app) {
  const login = await app.inject('/api/fuel/login');
  const to = new URL(login.headers.location);
  assert.equal(to.searchParams.get('scope'), 'account:read');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  const cookie = login.headers['set-cookie'].split(';')[0];
  const back = await app.inject({ url: `/api/fuel/callback?code=abc&state=${to.searchParams.get('state')}`, headers: { cookie } });
  assert.equal(back.statusCode, 303);
  return [back.headers['set-cookie']].flat().find(c => c.startsWith('rv_fuel=')).split(';')[0];
}

test('sign in, buy, come back: the page shows the fuel and never the key', async () => {
  const app = Fastify();
  await registerFuel(app, new DatabaseSync(':memory:'), env);
  assert.match((await app.inject('/api/fuel')).body, /Sign in with KmerHosting/);
  const cookie = await signIn(app);
  assert.deepEqual(mock.revoked, ['kh_oauth_test'], 'the access token is not kept');

  const post = headers => app.inject({
    method: 'POST', url: '/api/fuel/topups', payload: 'amount=1',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, ...headers },
  });
  assert.equal((await post({})).statusCode, 403, 'no Origin');
  assert.equal((await post({ origin: 'https://preview.example' })).statusCode, 403, 'another site');
  assert.equal(mock.charges.size, 0);

  const buy = await post({ origin: 'http://localhost:8085' });
  assert.equal(buy.statusCode, 303);
  assert.equal(buy.headers.location, `${base}/approve/chg_1`);
  assert.equal(onlyCharge().amount_micros, 3_000_000, 'the posted amount is ignored');

  onlyCharge().status = 'paid';
  const page = await app.inject({ url: '/api/fuel', headers: { cookie } });
  assert.match(page.body, /4,000 <span>Compute Fuel/);
  assert.ok(!page.body.includes(KEY) && !JSON.stringify(page.headers).includes(KEY));
  await app.close();
});

test('only listed accounts can buy; forged state and cookies are refused', async () => {
  const app = Fastify();
  await registerFuel(app, new DatabaseSync(':memory:'), env);
  assert.equal((await app.inject('/api/fuel/callback?code=abc&state=x')).statusCode, 400);

  mock.account = BOB;
  const cookie = await signIn(app);
  const headers = { cookie, origin: 'http://localhost:8085' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/fuel/topups', headers })).statusCode, 403);
  assert.equal(mock.charges.size, 0);

  const [payload, signature] = cookie.slice('rv_fuel='.length).split('.');
  const forged = Buffer.from(Buffer.from(payload, 'base64url').toString().replace(BOB, ALICE)).toString('base64url');
  const page = await app.inject({ url: '/api/fuel', headers: { cookie: `rv_fuel=${forged}.${signature}` } });
  assert.match(page.body, /Sign in with KmerHosting/);
  await app.close();
});
