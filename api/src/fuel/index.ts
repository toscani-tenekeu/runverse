import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { fuelConfig, type FuelConfig } from './config.js';
import { kmerhosting, KmerHostingError, type KmerHosting } from './kmerhosting.js';
import { MILLI, openLedger, type Ledger } from './ledger.js';
import { hostNet, meter, type MeterSource } from './meter.js';
import { csp } from './layout.js';
import { page, type View } from './page.js';
import {
  DEFAULT_SIZE, PLANS, effectiveSize, fuelMilli, isPaid, isPlan, nextUtcMidnight, rank, sizeById, sizesFor, utcDay,
  type PlanId,
} from './plans.js';
import { cookies } from './session.js';
import { topups, Unavailable, type OrderSpec } from './topup.js';
import { FuelEmptyError, hosted } from '../hosted.js';
import { visitor } from '../limits/identity.js';

// Hosted plans under /api/account and /api/fuel: KmerHosting sign-in, the account page, plans, top-ups,
// metering and the limits each plan gives. When they are off, none of this is registered and no table is made.

type User = { id: string; email: string };
const SESSION = 'rv_account';
const LOGIN = 'rv_fuel_login';
const SESSION_S = 30 * 86_400;
const SWEEP_MS = 2 * 60_000;
const PLAN_SWEEP_MS = 10 * 60_000;
/** Piston's memory limit per run (MEMORY_LIMIT_BYTES in docker-compose.yml): reserved while a run lasts. */
const RUN_MEMORY_MB = 512;
/** A project needs at least this much fuel to start (so it does not stop again within a minute). */
const START_MIN_MILLI = 1 * MILLI;

export interface FuelDeps {
  /** Replaces Docker in tests. */
  source?: MeterSource;
  /** Stops a project (workspace runtime). */
  stop?: (ws: string) => Promise<void>;
  /** Who created an anonymous project: its address key (limits/store.ts). */
  creatorKey?: (ws: string) => string | null;
  kmerhosting?: KmerHosting;
}

export async function registerFuel(app: FastifyInstance, db: DatabaseSync, env: Record<string, string | undefined> = process.env, deps: FuelDeps = {}) {
  let config: FuelConfig | null;
  try {
    config = fuelConfig(env);
  } catch (error) {
    app.log.error(`hosted plans stay off: ${(error as Error).message}`);
    return null;
  }
  if (!config) return null;
  const ledger = openLedger(db);
  await app.register(async scope => routes(scope, config, db, ledger, deps, env));
  return ledger;
}

const fuel = (milli: number) => (milli / MILLI).toLocaleString('en-US', { maximumFractionDigits: 1 });
const date = (at: number) => new Date(at).toISOString().slice(0, 10);

async function routes(app: FastifyInstance, config: FuelConfig, db: DatabaseSync, ledger: Ledger, deps: FuelDeps, env: Record<string, string | undefined>) {
  const api = deps.kmerhosting ?? kmerhosting(config);
  const orders = topups(config, ledger, api, app.log);
  const secret = ledger.secret();
  const jar = cookies(secret, config.publicUrl.startsWith('https:'));
  const origin = new URL(config.publicUrl).origin;
  const redirectUri = `${config.publicUrl}/api/fuel/callback`;

  // ---- Who pays ----
  /** The anonymous demo's allowance belongs to an address (IPv6: its /64), kept only as a keyed hash. */
  const anonId = (ipKey: string) => `ip:${createHmac('sha256', secret).update(`anon:${ipKey}`).digest('hex').slice(0, 24)}`;
  let creatorKey: (ws: string) => string | null;
  if (deps.creatorKey) creatorKey = deps.creatorKey;
  else { const { ownerOf } = await import('../limits/store.js'); creatorKey = ws => ownerOf(ws)?.ip_key ?? null; }
  const user = (req: FastifyRequest) => jar.get<User>(SESSION, req.headers.cookie);
  /** A project is paid by the account that owns it, or (anonymous demo) by the address that created it. */
  const payerOfWs = (ws: string): string | null => {
    const p = ledger.project(ws);
    if (p) return p.account;
    const key = creatorKey(ws);
    return key ? anonId(key) : null;
  };
  const payerOfReq = (req: FastifyRequest) => {
    const u = user(req);
    if (u) { ledger.ensureAccount(u.id, u.email); return u.id; }
    const id = anonId(visitor(req).key);
    ledger.ensureAccount(id);
    return id;
  };
  const planOf = (account: string) => ledger.account(account)?.plan ?? 'r1';

  function emptyMessage(account: string): string {
    const a = ledger.account(account);
    if (!a || a.plan === 'anon') {
      return `The anonymous demo's ${PLANS.anon.allowance} Compute Fuel for today are used up (they refill at 00:00 UTC). Sign in with KmerHosting to get Runverse 1: ${PLANS.r1.allowance} Compute Fuel per day, free. Your files are kept.`;
    }
    if (a.plan === 'r1') {
      return `Your ${PLANS.r1.allowance} Compute Fuel for today are used up. They refill at 00:00 UTC, or move to Runverse 2 for ${PLANS.r2.allowance.toLocaleString('en-US')} per month. Your files are kept.`;
    }
    if (a.period_end !== null && Date.now() >= a.period_end) {
      return `Your ${PLANS[a.plan].name} month ended on ${date(a.period_end)}. Renew it on your account page to get this month's ${PLANS[a.plan].allowance.toLocaleString('en-US')} Compute Fuel. Your files are kept.`;
    }
    return `Your Compute Fuel is used up. Buy a top-up (${dollars(config.priceMicros)} for ${config.fuel.toLocaleString('en-US')}) or move to a bigger plan on your account page. Your files are kept.`;
  }

  // ---- Metering ----
  const source = deps.source ?? await dockerSource(env.FUEL_HOST_NET_DIR || '/host/net');
  const stopWs = deps.stop ?? (await import('../workspace/runtime.js')).stop;
  const meters = meter(ledger, source, payerOfWs, config.meterMs);
  const stoppedFor = new Map<string, string>();

  async function meterTick() {
    const { empty } = await meters.tick();
    if (!empty.size) return;
    const now = Date.now();
    for (const ws of await source.running()) {
      const payer = payerOfWs(ws);
      if (!payer || !empty.has(payer)) continue;
      const message = emptyMessage(payer);
      stoppedFor.set(ws, message);
      app.log.info(`workspace ${ws}: fuel tank empty, stopping`);
      await stopWs(ws).catch(e => app.log.error(e));
    }
    for (const a of empty) ledger.markEmpty(a, now);
  }

  const timers = [
    setInterval(() => void orders.sweep().catch(e => app.log.error(e)), SWEEP_MS),
    setInterval(() => void meterTick().catch(e => app.log.error(e)), config.meterMs),
    setInterval(() => {
      try {
        // Renewals that came due, downgrades at the end of a month, the end of a grace period.
        for (const id of ledger.paidAccounts()) ledger.sync(id, Date.now());
        ledger.purgeAnon();
        ledger.forgetProjects();
      } catch (e) { app.log.error(e); }
    }, PLAN_SWEEP_MS),
  ];
  timers.forEach(t => t.unref());
  app.addHook('onClose', async () => timers.forEach(t => clearInterval(t)));

  // ---- What the rest of the API asks (see api/src/hosted.ts) ----
  Object.assign(hosted, {
    on: true,
    projectSpec(ws: string) {
      const p = ledger.project(ws);
      if (!p) return null;
      const plan = planOf(p.account);
      if (!isPlan(plan)) return null;
      const size = effectiveSize(plan, p.size);
      return { cpus: size.cpus, memoryMb: size.memoryMb, diskMb: PLANS[plan].diskMb };
    },
    diskApplied: (ws: string, mb: number) => { if (ledger.project(ws)) ledger.setDisk(ws, mb); },
    diskOf: (ws: string) => ledger.project(ws)?.disk_mb ?? null,
    dbSpec(ws: string) {
      const p = ledger.project(ws);
      const plan = p ? planOf(p.account) : null;
      return plan && isPlan(plan) ? { memoryMb: PLANS[plan].dbMemoryMb, diskMb: PLANS[plan].dbDiskMb } : null;
    },
    idleMs(ws: string, loadMs: number) {
      const p = ledger.project(ws);
      if (!p) return loadMs;
      const plan = planOf(p.account);
      if (!isPlan(plan)) return loadMs;
      const own = PLANS[plan].idleMinutes * 60_000;
      // Runverse 1 also gives way when the server is busy; paid plans sleep after their own delay only.
      return isPaid(plan) ? own : Math.min(own, loadMs);
    },
    keepsSlot(ws: string) {
      const p = ledger.project(ws);
      return !!p && isPaid(planOf(p.account));
    },
    startGate(ws: string) {
      const payer = payerOfWs(ws);
      if (!payer) return;
      ledger.ensureAccount(payer);
      if (ledger.balances(payer).total < START_MIN_MILLI) throw new FuelEmptyError(emptyMessage(payer));
      stoppedFor.delete(ws);
    },
    accountOf: (req: FastifyRequest) => user(req)?.id ?? null,
    projectAccount: (ws: string) => ledger.project(ws)?.account ?? null,
    accountLimits(account: string) {
      const a = ledger.ensureAccount(account);
      if (!isPlan(a.plan)) return null;
      const p = PLANS[a.plan];
      return { kept: p.kept, running: p.running, keptNow: ledger.projectCount(account), plan: p.name };
    },
    onCreated(req: FastifyRequest, ws: string) {
      const u = user(req);
      if (u) { ledger.ensureAccount(u.id, u.email); ledger.addProject(ws, u.id, DEFAULT_SIZE); }
    },
    runGate(req: FastifyRequest) {
      const payer = payerOfReq(req);
      if (ledger.balances(payer).total <= 0) throw new FuelEmptyError(emptyMessage(payer));
    },
    chargeRun(req: FastifyRequest, cpuMs: number, wallMs: number) {
      const u = { cpuMs: Math.max(0, cpuMs), memMbMs: RUN_MEMORY_MB * Math.max(0, wallMs), egressBytes: 0 };
      const milli = fuelMilli(u);
      if (milli <= 0) return;
      const payer = payerOfReq(req);
      ledger.tx(() => {
        ledger.addUsage(payer, 'runs', u, milli);
        ledger.burn(payer, milli, `r:${randomBytes(9).toString('base64url')}`);
      });
    },
    previewBytes: (ws: string, n: number) => meters.previewBytes(ws, n),
    stoppedFor: (ws: string) => stoppedFor.get(ws) ?? null,
  });

  // ---- Pages and forms ----
  // The account page's forms send a few short fields.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 2048 }, (_req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(String(body)))));
  /** A refusal or an error: a page for someone's browser, JSON for the editor and other programs. */
  const refuse = (req: FastifyRequest, reply: FastifyReply, status: number, body: { message: string }) =>
    req.headers.accept?.includes('text/html') ? html(reply, { message: body.message }, status) : reply.code(status).send(body);
  app.setErrorHandler<{ statusCode?: number; message: string }>((error, req, reply) => {
    if (error.statusCode && error.statusCode < 500) return refuse(req, reply, error.statusCode, error);
    app.log.error(error);
    return refuse(req, reply, 500, { message: 'Something went wrong with your Runverse account. Nothing was charged.' });
  });

  const html = (reply: FastifyReply, view: View, status = 200) => reply.code(status)
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store, no-transform') // a CDN must not rewrite the page: the policy would block what it adds
    .header('referrer-policy', 'same-origin')
    .header('x-frame-options', 'DENY')
    .header('content-security-policy', csp(new URL(config.authorizeUrl).origin))
    .send(page(view));

  const projectsOf = (account: string) => {
    const link = db.prepare(`SELECT expires_at, delete_token FROM snippets WHERE id = ? AND expires_at > ?`);
    return ledger.projects(account).flatMap(p => {
      const l = link.get(p.ws, Date.now()) as { expires_at: number; delete_token: string } | undefined;
      return l ? [{ id: p.ws, template: p.template, size: p.size, expiresAt: l.expires_at, token: l.delete_token }] : [];
    });
  };

  function view(req: FastifyRequest, message?: string, extra: Partial<View> = {}): View {
    const now = Date.now();
    const u = user(req);
    const payer = payerOfReq(req);
    const a = ledger.account(payer)!;
    const b = ledger.balances(payer, now);
    const period = ledger.period(payer, now)!;
    const base: View = {
      user: u ?? undefined,
      account: a,
      balance: b,
      allowance: period.amount * MILLI,
      refillAt: a.plan === 'anon' || a.plan === 'r1' ? nextUtcMidnight(now) : a.period_end,
      renewable: ledger.renewable(a, now),
      topup: { priceMicros: config.priceMicros, fuel: config.fuel },
      usage: u ? ledger.usage(payer, utcDay(now - 6 * 86_400_000)) : [],
      orders: u ? ledger.orders(u.id) : [],
      projects: u ? projectsOf(u.id).map(p => ({ ...p, size: effectiveSize(isPlan(a.plan) ? a.plan : 'r1', p.size).id })) : [],
      sizes: isPlan(a.plan) ? sizesFor(a.plan) : [],
      message,
      ...extra,
    };
    return base;
  }

  // Project previews share the parent domain, so SameSite is not enough: a form must come from this site.
  const sameOrigin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers.origin !== origin) return refuse(req, reply, 403, { message: 'This request did not come from Runverse.' });
  };
  const limit = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });
  const back = (reply: FastifyReply, note?: string) => reply.redirect(`/api/account${note ? `?note=${note}` : ''}`, 303);
  const NOTES: Record<string, string> = {
    next: 'Saved. The change applies at the end of your current month.',
    stay: 'Saved. Your plan renews as it is.',
    size: 'Saved. The new size applies the next time the project starts.',
    signin: 'Sign in with KmerHosting first.',
  };

  app.get<{ Querystring: { plan?: string; note?: string } }>('/api/account', { config: limit(30) }, async (req, reply) => {
    const u = user(req);
    const wanted = req.query.plan;
    if (wanted && isPlan(wanted) && !u) return reply.redirect(`/api/fuel/login?next=${encodeURIComponent(`/api/account?plan=${wanted}`)}`, 302);
    // Back from KmerHosting, or just looking: ask about this account's unfinished orders.
    if (u) for (const o of ledger.orders(u.id)) if (o.status === 'creating' || o.status === 'pending') await orders.refresh(o.id);
    const note = req.query.note && NOTES[req.query.note];
    return html(reply, view(req, note || undefined, { confirm: wanted && isPlan(wanted) ? wanted : undefined }));
  });

  // The address KmerHosting sends customers back to (registered with the merchant): the account page.
  app.get('/api/fuel', { config: limit(30) }, async (_req, reply) => reply.redirect('/api/account', 303));

  /** For the editor: who is signed in, the plan, the fuel. */
  app.get('/api/account/me', { config: limit(60) }, async req => {
    const v = view(req);
    const a = v.account!;
    return {
      enabled: true,
      signedIn: !!v.user,
      email: v.user?.email ?? null,
      plan: { id: a.plan, name: PLANS[a.plan].name },
      fuel: { total: v.balance!.total / MILLI, allowance: v.balance!.allowance / MILLI, bought: v.balance!.bought / MILLI, period: v.allowance! / MILLI },
      refillAt: v.refillAt,
      periodEnd: a.period_end,
      renewDue: !!v.renewable,
      accountUrl: '/api/account',
    };
  });

  /** For the editor: the signed-in account's projects with their owner keys, so any browser can open them. */
  app.get('/api/account/projects', { config: limit(30) }, async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ message: 'Sign in with KmerHosting to see your projects.' });
    return { projects: projectsOf(u.id) };
  });

  app.get<{ Querystring: { next?: string } }>('/api/fuel/login', { config: limit(10) }, async (req, reply) => {
    const state = randomBytes(18).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    // Only back to a Runverse page: never to another site.
    const next = typeof req.query.next === 'string' && /^\/(api\/account|editor|s\/)[A-Za-z0-9/?=&_.-]*$/.test(req.query.next) ? req.query.next : '/api/account';
    const to = new URL(config.authorizeUrl);
    to.search = new URLSearchParams({
      response_type: 'code', client_id: config.clientId, redirect_uri: redirectUri, scope: 'account:read', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }).toString();
    return reply.header('set-cookie', jar.set(LOGIN, { state, verifier, next }, 600)).redirect(to.toString(), 302);
  });
  app.get('/api/account/login', async (_req, reply) => reply.redirect('/api/fuel/login', 302));

  // logLevel: the address carries the authorization code, which has no business in the log.
  app.get<{ Querystring: { code?: string; state?: string } }>('/api/fuel/callback', { config: limit(10), logLevel: 'warn' }, async (req, reply) => {
    const login = jar.get<{ state: string; verifier: string; next?: string }>(LOGIN, req.headers.cookie);
    const { code, state } = req.query;
    reply.header('set-cookie', jar.clear(LOGIN));
    if (!login || typeof state !== 'string' || state !== login.state || typeof code !== 'string') {
      return html(reply, view(req, 'Sign-in was cancelled or took too long. Try again.'), 400);
    }
    try {
      const account = await api.account(code, login.verifier, redirectUri);
      ledger.ensureAccount(account.id, account.email);
      return reply.header('set-cookie', jar.set(SESSION, account, SESSION_S)).redirect(login.next || '/api/account', 303);
    } catch (error) {
      if (!(error instanceof KmerHostingError)) throw error;
      app.log.warn(`account sign-in: ${error.message}`);
      return html(reply, view(req, 'KmerHosting could not sign you in. Try again.'), 502);
    }
  });

  for (const path of ['/api/fuel/logout', '/api/account/logout']) {
    app.post(path, { preHandler: sameOrigin, config: limit(10) }, async (_req, reply) =>
      reply.header('set-cookie', jar.clear(SESSION)).redirect('/api/account', 303));
  }

  async function pay(req: FastifyRequest, reply: FastifyReply, account: string, spec: OrderSpec) {
    try {
      return reply.redirect(await orders.start(account, spec), 303);
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      return html(reply, view(req, error.message), 409);
    }
  }

  app.post('/api/fuel/topups', { preHandler: sameOrigin, config: limit(5) }, async (req, reply) => {
    const u = user(req);
    if (!u) return back(reply, 'signin');
    const a = ledger.ensureAccount(u.id, u.email);
    if (!PLANS[a.plan].topups) return html(reply, view(req, 'Top-ups come with Runverse 2 and Runverse 3. Choose one of them first.'), 403);
    return pay(req, reply, u.id, { kind: 'topup', priceMicros: config.priceMicros, fuel: config.fuel });
  });

  app.post<{ Body: { plan?: string } }>('/api/account/plan', { preHandler: sameOrigin, config: limit(10) }, async (req, reply) => {
    const u = user(req);
    if (!u) return back(reply, 'signin');
    const target = req.body?.plan;
    if (!isPlan(target)) return html(reply, view(req, 'Pick Runverse 1, Runverse 2 or Runverse 3.'), 400);
    const a = ledger.ensureAccount(u.id, u.email);
    const now = Date.now();
    const current = a.plan as PlanId;
    if (target === current) {
      if (isPaid(current)) { ledger.setNextPlan(u.id, null, now); return back(reply, 'stay'); }
      return back(reply);
    }
    if (target === 'r1') { ledger.setNextPlan(u.id, 'r1', now); return back(reply, 'next'); }
    const inGrace = a.period_end !== null && now >= a.period_end;
    if (isPaid(current) && rank(target) < rank(current) && !inGrace) {
      if (a.prepaid_plan) return html(reply, view(req, `Your next month of ${PLANS[a.prepaid_plan].name} is already paid. You can change plans after ${date(a.period_end!)}.`), 409);
      ledger.setNextPlan(u.id, target, now);
      return back(reply, 'next');
    }
    // A new paid plan, or an upgrade: paid now, a month from the moment it is paid.
    if (a.prepaid_plan) return html(reply, view(req, `Your next month of ${PLANS[a.prepaid_plan].name} is already paid. You can change plans after ${date(a.period_end!)}.`), 409);
    return pay(req, reply, u.id, { kind: 'plan', priceMicros: PLANS[target].priceMicros, fuel: 0, plan: target, purpose: 'start' });
  });

  app.post('/api/account/renew', { preHandler: sameOrigin, config: limit(10) }, async (req, reply) => {
    const u = user(req);
    if (!u) return back(reply, 'signin');
    const a = ledger.ensureAccount(u.id, u.email);
    if (!ledger.renewable(a)) return html(reply, view(req, 'There is nothing to renew right now. Renewal opens 7 days before your month ends.'), 409);
    const plan = (a.next_plan && isPaid(a.next_plan) ? a.next_plan : a.plan) as PlanId;
    return pay(req, reply, u.id, { kind: 'plan', priceMicros: PLANS[plan].priceMicros, fuel: 0, plan, purpose: 'renew', forPeriod: a.period_end });
  });

  app.post<{ Params: { id: string }; Body: { size?: string } }>('/api/account/projects/:id/size', { preHandler: sameOrigin, config: limit(20) }, async (req, reply) => {
    const u = user(req);
    if (!u) return back(reply, 'signin');
    const a = ledger.ensureAccount(u.id, u.email);
    const size = sizeById(req.body?.size);
    if (!size || !isPlan(a.plan) || !sizesFor(a.plan).includes(size)) return html(reply, view(req, 'That size is not part of your plan.'), 400);
    if (!/^[a-z0-9]{8}$/.test(req.params.id) || !ledger.setSize(req.params.id, u.id, size.id)) {
      return html(reply, view(req, 'That project is not one of yours.'), 404);
    }
    return back(reply, 'size');
  });
}

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2).replace(/\.00$/, '')}`;

/** Readings from Docker (containers) and the host's network counters (mounted read-only at FUEL_HOST_NET_DIR). */
async function dockerSource(netDir: string): Promise<MeterSource> {
  const { call, docker } = await import('../workspace/docker.js');
  const { running } = await import('../workspace/runtime.js');
  const { WS } = await import('../workspace/config.js');
  const list = async (labels: string[]) => {
    const filters = encodeURIComponent(JSON.stringify({ label: labels }));
    return call<{ Id: string }[]>('GET', `/containers/json?filters=${filters}`);
  };
  return {
    running: () => (WS.enabled ? running() : Promise.resolve([])),
    async containers(ws) {
      const found = [
        ...await list([`runverse.ws=${ws}`, 'runverse.ws.role=workspace', `runverse.ws.instance=${WS.instance}`]),
        ...await list(['runverse.db=1', `runverse.workspace=${ws}`]),
      ];
      const out = [];
      for (const c of found) {
        const info = await docker('GET', `/containers/${c.Id}/json`);
        const stats = await docker('GET', `/containers/${c.Id}/stats?stream=false&one-shot=true`, undefined, 10_000);
        if (info.status !== 200 || stats.status !== 200 || !info.data?.State?.Running) continue;
        out.push({
          id: c.Id,
          startedAt: String(info.data.State.StartedAt),
          cpuNs: Number(stats.data?.cpu_stats?.cpu_usage?.total_usage ?? 0),
          memoryBytes: Number(info.data.HostConfig?.Memory || stats.data?.memory_stats?.limit || 0),
        });
      }
      return out;
    },
    bridgeRx: hostNet(netDir),
  };
}

