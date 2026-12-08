import { readFile } from 'node:fs/promises';
import { WS } from '../workspace/config.js';
import { BusyError, lastActivity, running, start, stop } from '../workspace/runtime.js';
import { LIMITS } from './config.js';
import { ownerOf } from './store.js';
import type { Visitor } from './identity.js';
import { hosted } from '../hosted.js';

// Workspace slots, the waiting room, and the idle timeout that shrinks as slots fill up.
//
// A slot is a running workspace (WS_MAX_RUNNING of them). A start is admitted when a slot is free, the host
// has WS_MIN_FREE_MB of memory available, and nobody is waiting already; otherwise it joins a FIFO queue
// (WS_QUEUE_MAX places). The browser polls its place every few seconds; a place not polled for
// WS_QUEUE_STALE_SECONDS is dropped. When a slot frees up the head of the queue is started right away,
// without waiting for its next poll.
//
// Idle: a workspace is active while any of these happen (each calls touch()):
//   - the editor heartbeat (every minute while the tab is visible AND the visitor typed, clicked or
//     scrolled in the last WS_HEARTBEAT_INTERACTION_MINUTES; the browser says so with x-rv-active),
//   - keystrokes in one of its terminals (output alone does not count: a dev server printing logs is not a person),
//   - a file saved, created, moved or deleted from the editor,
//   - preview traffic (an HTTP request or WebSocket data through rv-<id>-<port>),
//   - a start or restart.
// It is idle for the time since the last of these, and stopped once that passes the current limit:
// WS_IDLE_MINUTES (30) normally, WS_IDLE_BUSY_MINUTES (10) from WS_IDLE_BUSY_AT occupancy,
// WS_IDLE_FULL_MINUTES (5) from WS_IDLE_FULL_AT, and WS_IDLE_QUEUE_MINUTES (5) while anyone waits; then the
// longest-idle workspace is stopped first.

interface Waiter { id: string; key: string; browser: string | null; since: number; seen: number; error?: string }
const waiters: Waiter[] = [];
/** Workspaces given a slot that are still starting: they count as running. Value: when admitted. */
const admitted = new Map<string, number>();
/** Who started each running workspace (the per-visitor running cap counts these). */
const startedBy = new Map<string, { key: string; browser: string | null; at: number }>();
/** When recent slots freed up, to estimate how fast the queue moves. */
const freedAt: number[] = [];

let runningIds: string[] = [];
let runningAt = 0;
let refreshing: Promise<string[]> | null = null;

/** Running workspaces of this install, cached for a couple of seconds (Docker is asked at most every 2 s). */
export async function runningNow(fresh = false): Promise<string[]> {
  if (!fresh && Date.now() - runningAt < 2000) return runningIds;
  refreshing ??= running().then(ids => { runningIds = ids; runningAt = Date.now(); return ids; }).finally(() => { refreshing = null; });
  return refreshing;
}

export async function memAvailableMb(): Promise<number> {
  // The API container sees the host's /proc/meminfo (no lxcfs), which is what we want.
  const text = await readFile('/proc/meminfo', 'utf8').catch(() => '');
  const m = /MemAvailable:\s+(\d+) kB/.exec(text);
  return m ? Math.floor(Number(m[1]) / 1024) : Infinity;
}

/** Slots in use: running workspaces plus those admitted and still starting. */
async function used(fresh = false) {
  const ids = await runningNow(fresh);
  for (const [id, at] of admitted) if (ids.includes(id) || Date.now() - at > 120_000) admitted.delete(id);
  return { ids, count: ids.length + admitted.size };
}

export async function hasRoom(fresh = false) {
  const { count } = await used(fresh);
  return count < WS.maxRunning && (await memAvailableMb()) >= LIMITS.minFreeMb;
}

/** Current idle limit, from occupancy and the queue. */
export function idleLimitMs(withQueue = true): number {
  const occ = (runningIds.length + admitted.size) / Math.max(1, WS.maxRunning);
  let min = LIMITS.idleMinutes;
  if (occ >= LIMITS.idleBusyAt) min = Math.min(min, LIMITS.idleBusyMinutes);
  if (occ >= LIMITS.idleFullAt) min = Math.min(min, LIMITS.idleFullMinutes);
  if (withQueue && waiters.length) min = Math.min(min, LIMITS.idleQueueMinutes);
  return min * 60_000;
}

const sameVisitor = (a: { key: string; browser: string | null }, v: Visitor) =>
  a.key === v.key || (!!v.browser && a.browser === v.browser);

/** Workspaces this visitor has running or waiting (other than `except`). */
export async function visitorLoad(v: Visitor, except?: string) {
  const ids = await runningNow();
  const mine = ids.filter(id => id !== except).filter(id => {
    const by = startedBy.get(id) ?? (() => { const o = ownerOf(id); return o && { key: o.ip_key, browser: o.browser }; })();
    return by ? sameVisitor(by, v) : false;
  });
  const queued = waiters.filter(w => w.id !== except && sameVisitor(w, v)).map(w => w.id);
  return { running: mine, queued };
}

export function queueInfo(id: string) {
  const i = waiters.findIndex(w => w.id === id);
  if (i < 0) return null;
  waiters[i].seen = Date.now();
  return { position: i + 1, waiting: waiters.length, etaSeconds: eta(i + 1), error: waiters[i].error };
}

/**
 * Estimated seconds until the place `position` gets a slot: running workspaces stop once idle for the queue
 * limit, so the earliest possible stops are known; how fast slots actually freed up lately is the other bound.
 */
function eta(position: number): number {
  const now = Date.now();
  const limit = LIMITS.idleQueueMinutes * 60_000;
  const deadlines = runningIds.map(id => Math.max(now, (lastActivity(id) ?? now) + limit)).sort((a, b) => a - b);
  const byIdle = deadlines.length >= position ? (deadlines[position - 1] - now) / 1000 : limit / 1000;
  const recent = freedAt.filter(t => now - t < 30 * 60_000);
  const byRate = recent.length >= 2 ? position * ((now - recent[0]) / recent.length) / 1000 : 0;
  return Math.max(10, Math.round(Math.max(byIdle, byRate) + 10));
}

export class QueueFullError extends Error {}

// Admission decisions (look at the free slots, then take one) run one at a time, or concurrent starts
// would all see the same free slot.
let lock: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = lock.then(fn, fn);
  lock = next.catch(() => {});
  return next;
}

/**
 * Asks for a slot for workspace `id`. "run": go ahead and start it (a slot is held for it). "queued": it waits
 * in line (or keeps its place); the slot comes by itself, the browser just polls.
 */
export function requestSlot(id: string, v: Visitor): Promise<{ status: 'run' } | { status: 'queued'; position: number; waiting: number; etaSeconds: number }> {
  return serial(() => requestSlotNow(id, v));
}
async function requestSlotNow(id: string, v: Visitor): Promise<{ status: 'run' } | { status: 'queued'; position: number; waiting: number; etaSeconds: number }> {
  const ids = await runningNow();
  if (ids.includes(id) || admitted.has(id)) return { status: 'run' };
  const at = waiters.findIndex(w => w.id === id);
  if (at < 0 && !waiters.length && await hasRoom(true)) {
    admit(id, v);
    return { status: 'run' };
  }
  if (at < 0) {
    if (waiters.length >= LIMITS.queueMax) throw new QueueFullError('Runverse is very busy right now: every workspace slot is taken and the waiting line is full. Try again in a few minutes.');
    waiters.push({ id, key: v.key, browser: v.browser, since: Date.now(), seen: Date.now() });
  }
  await dispatchNow(); // we hold the lock: hand out any free slot right away
  if (admitted.has(id)) return { status: 'run' };
  return { status: 'queued', ...queueInfo(id)! };
}

function admit(id: string, v: { key: string; browser: string | null }) {
  admitted.set(id, Date.now());
  startedBy.set(id, { key: v.key, browser: v.browser, at: Date.now() });
}

/** Gate for runtime.start(): an admitted workspace passes; any other start needs a free slot and nobody waiting. */
export function canStart(id: string) { return serial(() => canStartNow(id)); }
async function canStartNow(id: string) {
  if (admitted.has(id)) return;
  const ids = await runningNow(true);
  if (ids.includes(id)) return;
  if (!waiters.length && await hasRoom(true)) { admitted.set(id, Date.now()); return; }
  throw new BusyError(`All ${WS.maxRunning} workspace slots are taken. Start it again to wait in line.`);
}

/** Given a slot and still starting. */
export const isStarting = (id: string) => admitted.has(id);

export const leaveQueue = (id: string) => {
  const i = waiters.findIndex(w => w.id === id);
  if (i >= 0) waiters.splice(i, 1);
  return i >= 0;
};

/** A workspace stopped: its slot is free. */
export function released(id: string) {
  admitted.delete(id);
  startedBy.delete(id);
  runningIds = runningIds.filter(x => x !== id);
  freedAt.push(Date.now());
  while (freedAt.length > 30) freedAt.shift();
  void dispatch();
}

let dispatching = false;
/** Hands free slots to the front of the queue, starting those workspaces. */
export function dispatch() { return serial(dispatchNow); }
async function dispatchNow() {
  if (dispatching) return;
  dispatching = true;
  try {
    const now = Date.now();
    for (let i = waiters.length - 1; i >= 0; i--) if (now - waiters[i].seen > LIMITS.queueStaleMs) waiters.splice(i, 1);
    while (waiters.length && await hasRoom(true)) {
      const w = waiters.shift()!;
      admit(w.id, w);
      start(w.id).catch(e => {
        admitted.delete(w.id);
        startedBy.delete(w.id);
        // Lost a race for the last slot: back to the front of the line. Any other error is shown to the visitor.
        if (e instanceof BusyError) waiters.unshift({ ...w, seen: Date.now() });
        else console.error(`[limits] queued start of ${w.id} failed:`, e);
      });
    }
  } finally {
    dispatching = false;
  }
}

/**
 * Every few seconds: stop workspaces idle past the current limit (longest idle first), and while someone is
 * waiting free one more slot from the longest-idle workspace idle at least WS_IDLE_QUEUE_MINUTES.
 */
export async function tick(log: { info: (m: string) => void; error: (m: unknown) => void }) {
  try {
    const ids = await runningNow(true);
    const now = Date.now();
    const idle = ids.filter(id => !admitted.has(id))
      .map(id => ({ id, idleMs: now - (lastActivity(id) ?? now) }))
      .sort((a, b) => b.idleMs - a.idleMs);
    const load = idleLimitMs(false);
    const gone = new Set<string>();
    for (const w of idle) {
      // Hosted plans: each project sleeps after its own plan's delay (paid plans ignore the load).
      const limit = hosted.idleMs(w.id, load);
      if (w.idleMs <= limit) continue;
      log.info(`workspace ${w.id} idle ${Math.round(w.idleMs / 60_000)} min (limit ${limit / 60_000} min), stopping`);
      await stop(w.id).catch(e => log.error(e));
      gone.add(w.id);
    }
    // People waiting and still no room: the longest-idle workspaces past the queue limit give up their slots, one per waiter.
    const { count } = await used(true);
    const lowMemory = (await memAvailableMb()) < LIMITS.minFreeMb;
    let short = lowMemory ? waiters.length : Math.min(waiters.length, count + waiters.length - WS.maxRunning);
    for (const w of idle) {
      if (gone.has(w.id) || hosted.keepsSlot(w.id)) continue;
      if (short <= 0 || w.idleMs <= LIMITS.idleQueueMinutes * 60_000) break;
      log.info(`workspace ${w.id} idle ${Math.round(w.idleMs / 60_000)} min while ${waiters.length} wait, stopping`);
      await stop(w.id).catch(e => log.error(e));
      short--;
    }
    await dispatch();
  } catch (e) { log.error(e); }
}

export const snapshot = () => ({
  slots: WS.maxRunning,
  running: runningIds.length,
  starting: admitted.size,
  waiting: waiters.map(w => ({ id: w.id, key: w.key, waitedSeconds: Math.round((Date.now() - w.since) / 1000) })),
  idleLimitMinutes: idleLimitMs() / 60_000,
  startedBy: Object.fromEntries(startedBy),
});
