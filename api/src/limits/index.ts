import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { WS } from '../workspace/config.js';
import { call } from '../workspace/docker.js';
import { hooks, onStop } from '../workspace/runtime.js';
import { checkToken, getSnippet } from '../db.js';
import { LIMITS } from './config.js';
import { visitor, type Visitor } from './identity.js';
import { acquireCreate, acquireRun, classify, take } from './ratelimit.js';
import { banFor, forgetDeleted, ownedCount, recordOwner } from './store.js';
import {
  QueueFullError, canStart, idleLimitMs, isStarting, leaveQueue, queueInfo, released, requestSlot, runningNow, tick, visitorLoad,
} from './slots.js';
import { afterStart, cooldown, sample } from './abuse.js';
import { verifyTurnstile } from './turnstile.js';
import { startAdminServer } from './admin.js';
import { FuelEmptyError, hosted } from '../hosted.js';

// Fair sharing and abuse limits, wired into the API from the outside: request hooks in front of the existing
// routes, and the runtime's hooks (idle limit, start gate, after-start step). See config.ts for every setting.

const ID = /^[a-z0-9]{8}$/;
const SERVER_ENGINES = new Set(['mariadb', 'postgres', 'mongo', 'redis']);

const tooMany = (reply: FastifyReply, wait: number, message: string) =>
  reply.code(429).header('retry-after', String(wait)).send({ message, retryAfter: wait, limit: 'rate' });

const banned = (reply: FastifyReply, v: Visitor) => {
  const b = banFor(v);
  if (!b) return false;
  const until = b.expires_at ? ` until ${new Date(b.expires_at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
  reply.code(403).send({ message: `This address or browser is blocked from Runverse${until}.`, limit: 'banned' });
  return true;
};

const tokenOf = (req: FastifyRequest) => {
  const t = req.headers['x-workspace-token'];
  return typeof t === 'string' ? t : undefined;
};

async function runningSidecars(ws: string): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: ['runverse.db=1', `runverse.workspace=${ws}`] }));
  const list = await call<{ Labels: Record<string, string> }[]>('GET', `/containers/json?filters=${filters}`);
  return list.map(c => c.Labels['runverse.engine']).filter(Boolean);
}

export async function registerLimits(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0];
    const cls = classify(req.method, url);
    if (!cls) return;
    const v = visitor(req);

    const wait = take(v.key, cls);
    if (wait) return tooMany(reply, wait, `Slow down a little: too many requests. Try again in ${wait} s.`);
    const bwait = v.browser ? take(`b:${v.browser}`, cls) : 0;
    if (bwait) return tooMany(reply, bwait, `Slow down a little: too many requests. Try again in ${bwait} s.`);

    if (cls === 'create') {
      if (banned(reply, v)) return;
      if (url === '/api/snippets') return;
      // Signed in (hosted plans): the plan's number of kept projects instead of the per-visitor one.
      const account = hosted.accountOf(req);
      const plan = account ? hosted.accountLimits(account) : null;
      if (plan) {
        if (plan.keptNow >= plan.kept) {
          return reply.code(429).send({ limit: 'workspaces', link: '/api/account', message: `${plan.plan} keeps up to ${plan.kept} projects. Delete one you no longer need (My projects), or move to a bigger plan.` });
        }
      } else if (ownedCount(v) >= LIMITS.workspacesPerVisitor) {
        return reply.code(429).send({ limit: 'workspaces', message: `You already have ${LIMITS.workspacesPerVisitor} projects. Delete one you no longer need (My projects) to make a new one.` });
      }
      const problem = await verifyTurnstile(req.headers['x-turnstile-token'] as string | undefined, v.ip);
      if (problem) return reply.code(403).send({ message: problem, limit: 'turnstile' });
      const release = await acquireCreate();
      if (!release) return reply.code(503).header('retry-after', '30').send({ message: 'Many projects are being made right now. Try again in a moment.', busy: true, limit: 'creates' });
      if (req.raw.destroyed || reply.raw.closed) { release(); return; } // the visitor gave up while waiting
      reply.raw.on('close', release);
      return;
    }

    if (cls === 'run') {
      if (banned(reply, v)) return;
      const release = acquireRun(v.key);
      if (typeof release === 'string') return reply.code(429).header('retry-after', '3').send({ message: release, retryAfter: 3, limit: 'runs' });
      reply.raw.on('close', release);
      return;
    }

    // Starting a workspace: bans, cooldown after abuse, the per-visitor running cap, then a slot or the queue.
    const start = /^\/api\/workspaces\/([a-z0-9]{8})\/start$/.exec(url);
    if (start && req.method === 'POST' && WS.enabled) {
      const id = start[1];
      if (getSnippet(id)?.kind !== 'workspace' || !checkToken(id, tokenOf(req))) return; // the route answers 403/404
      if (banned(reply, v)) return;
      const cool = cooldown(id);
      if (cool) return reply.code(423).send({ message: cool, limit: 'flagged' });
      const up = await runningNow();
      if (!up.includes(id)) {
        try { hosted.startGate(id); } catch (e) {
          if (e instanceof FuelEmptyError) return reply.code(402).send({ message: e.message, limit: 'fuel', link: e.link });
          throw e;
        }
      }
      // A project of a signed-in account: its plan's number of running projects, counted per account.
      const account = up.includes(id) ? null : hosted.projectAccount(id);
      const plan = account ? hosted.accountLimits(account) : null;
      if (plan) {
        const mine = up.filter(x => x !== id && hosted.projectAccount(x) === account);
        if (mine.length >= plan.running) {
          return reply.code(429).send({
            limit: 'running', running: mine, queued: [], link: '/api/account',
            message: `${plan.plan} runs up to ${plan.running} projects at once. Stop one of them to start this one.`,
          });
        }
      } else if (!up.includes(id)) {
        const load = await visitorLoad(v, id);
        if (load.running.length + load.queued.length >= LIMITS.runningPerVisitor) {
          return reply.code(429).send({
            limit: 'running', running: load.running, queued: load.queued,
            message: `You already have ${LIMITS.runningPerVisitor} projects running. Stop one of them to start this one.`,
          });
        }
      }
      try {
        const slot = await requestSlot(id, v);
        if (slot.status === 'queued') return reply.code(202).send({ running: false, queued: true, ...slot });
      } catch (e) {
        if (e instanceof QueueFullError) return reply.code(503).header('retry-after', '120').send({ message: e.message, busy: true, limit: 'queue' });
        throw e;
      }
      return;
    }

    // Databases: at most N server sidecars running at once in a workspace.
    const db = /^\/api\/ws\/([a-z0-9]{8})\/db\/(?:([a-z]+)(?:\/(start|restart))?|start)$/.exec(url);
    if (db && req.method === 'POST' && checkToken(db[1], tokenOf(req))) {
      const [, ws, engine, action] = db;
      const adding = engine && SERVER_ENGINES.has(engine) && (action === 'start' || action === undefined);
      if (adding) {
        const up: string[] = await runningSidecars(ws).catch(() => []);
        if (!up.includes(engine) && up.length >= LIMITS.dbRunningPerWorkspace) {
          return reply.code(409).send({ limit: 'databases', message: `${LIMITS.dbRunningPerWorkspace} databases can run at once in a project. Stop one (${up.join(', ')}) first.` });
        }
      }
    }
  });

  // Who made each new workspace, for the per-visitor caps and the admin list.
  app.addHook('onSend', async (req, reply, payload) => {
    if (reply.statusCode !== 201 || req.method !== 'POST') return payload;
    const url = req.url.split('?')[0];
    if (url !== '/api/workspaces' && !/^\/api\/workspaces\/[a-z0-9]{8}\/fork$/.test(url)) return payload;
    try {
      const id = JSON.parse(String(payload)).id;
      if (typeof id === 'string' && ID.test(id)) { recordOwner(id, visitor(req)); hosted.onCreated(req, id); }
    } catch { /* not JSON */ }
    return payload;
  });

  // The waiting room: the browser polls its place every few seconds (and so keeps it).
  app.get<{ Params: { id: string } }>('/api/workspaces/:id/queue', async (req, reply) => {
    const { id } = req.params;
    if (!ID.test(id) || !checkToken(id, tokenOf(req))) return reply.code(403).send({ message: 'Only the owner of this workspace can do that.' });
    const q = queueInfo(id);
    if (q) return { running: false, queued: true, ...q };
    const up = (await runningNow(true)).includes(id);
    // Its turn came and it is starting: still "in line" for the browser, at place 0.
    if (!up && isStarting(id)) return { running: false, queued: true, position: 0, waiting: 0, etaSeconds: 10 };
    return { running: up, queued: false };
  });
  app.delete<{ Params: { id: string } }>('/api/workspaces/:id/queue', async (req, reply) => {
    const { id } = req.params;
    if (!ID.test(id) || !checkToken(id, tokenOf(req))) return reply.code(403).send({ message: 'Only the owner of this workspace can do that.' });
    return { left: leaveQueue(id) };
  });

  app.get('/api/limits', async () => ({
    turnstileSiteKey: LIMITS.turnstile.enabled ? LIMITS.turnstile.siteKey : null,
    idleMinutes: Math.round(idleLimitMs() / 60_000),
    runningPerVisitor: LIMITS.runningPerVisitor,
    workspacesPerVisitor: LIMITS.workspacesPerVisitor,
  }));

  if (!WS.enabled) return;
  hooks.idleLimitMs = (id?: string) => (id ? hosted.idleMs(id, idleLimitMs()) : idleLimitMs());
  hooks.canStart = canStart;
  hooks.afterStart = afterStart;
  onStop.push(released);
  setInterval(() => void tick(app.log), 10_000).unref();
  setInterval(() => void sample(app.log).catch(e => app.log.error(e)), LIMITS.cpuSampleMs).unref();
  setInterval(() => forgetDeleted(), 3_600_000).unref();
  startAdminServer(app.log);
}
