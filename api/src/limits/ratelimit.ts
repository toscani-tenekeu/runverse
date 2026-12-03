import { LIMITS } from './config.js';

// Request rates per visitor and route class: a token bucket each (rate per minute, burst), in memory.

export type RouteClass = keyof typeof LIMITS.rates;

/** Which class a request belongs to, or null for routes that are not limited here. */
export function classify(method: string, url: string): RouteClass | null {
  const path = url.split('?')[0];
  if (!path.startsWith('/api/')) return null;
  if (path === '/api/health' || path === '/api/version') return null;
  if (method === 'POST' && (path === '/api/workspaces' || /^\/api\/workspaces\/[^/]+\/fork$/.test(path) || path === '/api/snippets')) return 'create';
  if (method === 'POST' && /^\/api\/workspaces\/[^/]+\/(start|stop|restart)$/.test(path)) return 'start';
  if (method === 'POST' && (path === '/api/run' || path === '/api/terminal')) return 'run';
  if (/^\/api\/workspaces\/[^/]+\/(tree|file|fs|zip)$/.test(path)) return 'files';
  if (path.startsWith('/api/ws/')) return 'db';
  return 'other';
}

interface Bucket { tokens: number; at: number }
const buckets = new Map<string, Bucket>();

/** Takes one token. Returns 0 when allowed, otherwise the seconds to wait. */
export function take(key: string, cls: RouteClass, now = Date.now()): number {
  const { perMinute, burst } = LIMITS.rates[cls];
  if (perMinute <= 0) return 0;
  const id = `${cls}|${key}`;
  const rate = perMinute / 60_000; // tokens per ms
  const b = buckets.get(id) ?? { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + (now - b.at) * rate);
  b.at = now;
  buckets.set(id, b);
  if (b.tokens >= 1) { b.tokens -= 1; return 0; }
  return Math.max(1, Math.ceil((1 - b.tokens) / rate / 1000));
}

// Full buckets carry no information: drop them so the map stays small.
setInterval(() => {
  const now = Date.now();
  for (const [id, b] of buckets) {
    const { perMinute, burst } = LIMITS.rates[id.slice(0, id.indexOf('|')) as RouteClass];
    if (b.tokens + (now - b.at) * (perMinute / 60_000) >= burst) buckets.delete(id);
  }
}, 60_000).unref();

// ---- Snippet runs in flight (Piston has a few workers; one visitor must not hold them all) ----
const inFlight = new Map<string, number>();
let total = 0;

/** Reserves a run for this visitor; returns a release function, or a message saying why not. */
export function acquireRun(key: string): (() => void) | string {
  const mine = inFlight.get(key) ?? 0;
  if (mine >= LIMITS.runsInFlightPerVisitor) return `You already have ${mine} runs going. Wait for them to finish.`;
  if (total >= LIMITS.runsInFlightTotal) return 'The code runner is very busy right now. Try again in a few seconds.';
  inFlight.set(key, mine + 1);
  total++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    total--;
    const n = (inFlight.get(key) ?? 1) - 1;
    if (n <= 0) inFlight.delete(key); else inFlight.set(key, n);
  };
}

export const runsInFlight = () => total;

// ---- Projects being created at once: the rest wait (up to a minute) instead of overloading the disk ----
let creating = 0;
const createWaiters: (() => void)[] = [];

/** Resolves with a release function once a create may go ahead, or null after waiting `maxWaitMs`. */
export function acquireCreate(maxWaitMs = 60_000): Promise<(() => void) | null> {
  const grant = () => {
    creating++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      creating--;
      createWaiters.shift()?.();
    };
  };
  if (creating < LIMITS.createsInFlight) return Promise.resolve(grant());
  return new Promise(resolve => {
    const go = () => { clearTimeout(timer); resolve(grant()); };
    const timer = setTimeout(() => {
      const i = createWaiters.indexOf(go);
      if (i >= 0) createWaiters.splice(i, 1);
      resolve(null);
    }, maxWaitMs);
    createWaiters.push(go);
  });
}
