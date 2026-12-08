import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { fuelConfig, mayBuy, type FuelConfig } from './config.js';
import { kmerhosting, KmerHostingError } from './kmerhosting.js';
import { openLedger } from './ledger.js';
import { page, type View } from './page.js';
import { cookies } from './session.js';
import { topups, Unavailable } from './topup.js';

// Compute Fuel top-ups under /api/fuel. When they are off, none of this is registered and no table is made.

type User = { id: string; email: string };
const SESSION = 'rv_fuel';
const LOGIN = 'rv_fuel_login';
const SWEEP_MS = 2 * 60_000;

export async function registerFuel(app: FastifyInstance, db: DatabaseSync, env: Record<string, string | undefined> = process.env) {
  let config: FuelConfig | null;
  try {
    config = fuelConfig(env);
  } catch (error) {
    app.log.error(`fuel top-ups stay off: ${(error as Error).message}`);
    return;
  }
  if (!config) return;
  if (!config.allowed.length) app.log.warn('fuel: FUEL_ALLOWED_ACCOUNTS is empty, so no account can buy yet');
  await app.register(async scope => routes(scope, config, db));
}

function routes(app: FastifyInstance, config: FuelConfig, db: DatabaseSync) {
  const ledger = openLedger(db);
  const api = kmerhosting(config);
  const orders = topups(config, ledger, api, app.log);
  const jar = cookies(ledger.secret(), config.publicUrl.startsWith('https:'));
  const origin = new URL(config.publicUrl).origin;
  const redirectUri = `${config.publicUrl}/api/fuel/callback`;

  const timer = setInterval(() => void orders.sweep().catch(e => app.log.error(e)), SWEEP_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));

  // The page's forms carry no fields: whatever is posted is ignored.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 1024 }, (_req, _body, done) => done(null, undefined));
  app.setErrorHandler<{ statusCode?: number; message: string }>((error, _req, reply) => {
    if (error.statusCode && error.statusCode < 500) return reply.code(error.statusCode).send(error);
    app.log.error(error);
    return reply.code(500).send({ message: 'Something went wrong with Compute Fuel. Nothing was charged.' });
  });

  const user = (req: FastifyRequest) => jar.get<User>(SESSION, req.headers.cookie);
  const html = (reply: FastifyReply, view: View, status = 200) => reply.code(status)
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .header('referrer-policy', 'same-origin')
    .header('content-security-policy',
      `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${new URL(config.authorizeUrl).origin}`)
    .send(page(config, view));
  const wallet = (u: User, message?: string): View => ({ user: u, balance: ledger.balance(u.id), orders: ledger.orders(u.id), message });

  // Project previews share the parent domain, so SameSite is not enough: a form must come from this site.
  const sameOrigin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers.origin !== origin) return reply.code(403).send({ message: 'This request did not come from Runverse.' });
  };
  const limit = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });

  app.get('/api/fuel', { config: limit(30) }, async (req, reply) => {
    const u = user(req);
    if (!u) return html(reply, {});
    // Back from KmerHosting, or just looking: ask about this account's unfinished order.
    for (const o of ledger.orders(u.id)) await orders.refresh(o.id);
    return html(reply, wallet(u));
  });

  app.get('/api/fuel/login', { config: limit(10) }, async (_req, reply) => {
    const state = randomBytes(18).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const to = new URL(config.authorizeUrl);
    to.search = new URLSearchParams({
      response_type: 'code', client_id: config.clientId, redirect_uri: redirectUri, scope: 'account:read', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }).toString();
    return reply.header('set-cookie', jar.set(LOGIN, { state, verifier }, 600)).redirect(to.toString(), 302);
  });

  // logLevel: the address carries the authorization code, which has no business in the log.
  app.get<{ Querystring: { code?: string; state?: string } }>('/api/fuel/callback', { config: limit(10), logLevel: 'warn' }, async (req, reply) => {
    const login = jar.get<{ state: string; verifier: string }>(LOGIN, req.headers.cookie);
    const { code, state } = req.query;
    reply.header('set-cookie', jar.clear(LOGIN));
    if (!login || typeof state !== 'string' || state !== login.state || typeof code !== 'string') {
      return html(reply, { message: 'Sign-in was cancelled or took too long. Try again.' }, 400);
    }
    try {
      const account = await api.account(code, login.verifier, redirectUri);
      return reply.header('set-cookie', jar.set(SESSION, account, 12 * 3600)).redirect('/api/fuel', 303);
    } catch (error) {
      if (!(error instanceof KmerHostingError)) throw error;
      app.log.warn(`fuel sign-in: ${error.message}`);
      return html(reply, { message: 'KmerHosting could not sign you in. Try again.' }, 502);
    }
  });

  app.post('/api/fuel/logout', { preHandler: sameOrigin, config: limit(10) }, async (_req, reply) =>
    reply.header('set-cookie', jar.clear(SESSION)).redirect('/api/fuel', 303));

  app.post('/api/fuel/topups', { preHandler: sameOrigin, config: limit(5) }, async (req, reply) => {
    const u = user(req);
    if (!u) return reply.redirect('/api/fuel', 303);
    if (!mayBuy(config, u.id)) return html(reply, wallet(u), 403);
    try {
      return reply.redirect(await orders.start(u.id), 303);
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      return html(reply, wallet(u, error.message), 503);
    }
  });
}
