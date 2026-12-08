import { readFile } from 'node:fs/promises';
import { WS, containerName } from '../workspace/config.js';
import { docker } from '../workspace/docker.js';
import { specOf, stop } from '../workspace/runtime.js';
import { LIMITS } from './config.js';
import { addBan, addFlag, flagCountSince, lastFlagOf } from './store.js';
import { runningNow } from './slots.js';

// Sustained full CPU (crypto mining, a runaway loop) and disk throttling.
//
// Every ABUSE_CPU_SAMPLE_SECONDS the CPU time of each running workspace is read from Docker. A workspace that
// uses at least ABUSE_CPU_HOT (90 %) of its CPU quota without a break for ABUSE_CPU_MINUTES (10) is throttled
// to ABUSE_THROTTLE_CPUS (0.25). Builds and installs stay well under that (a Next.js production build: under
// 2 minutes at 1 CPU). If it still uses all of the smaller quota ABUSE_CPU_STOP_MINUTES later, it is stopped
// and flagged: it can't start again for ABUSE_FLAG_COOLDOWN_MINUTES, and ABUSE_FLAGS_TO_BAN flags from one
// visitor within a day ban them for ABUSE_BAN_HOURS. A start puts the normal quota back.

interface Sample { cpuNs: number; at: number; cpu: number; memMb: number }
interface Heat { hotSince: number | null; throttledAt: number | null }
const samples = new Map<string, Sample>();
const heat = new Map<string, Heat>();

export const usageOf = (id: string) => samples.get(id);
export const heatOf = (id: string) => heat.get(id);

async function read(id: string) {
  const r = await docker('GET', `/containers/${containerName(id)}/stats?stream=false&one-shot=true`, undefined, 10_000);
  if (r.status !== 200) return null;
  const d = r.data as { cpu_stats?: { cpu_usage?: { total_usage?: number } }; memory_stats?: { usage?: number; stats?: { inactive_file?: number } } };
  const mem = (d.memory_stats?.usage ?? 0) - (d.memory_stats?.stats?.inactive_file ?? 0);
  return { cpuNs: d.cpu_stats?.cpu_usage?.total_usage ?? 0, memMb: Math.round(mem / 1048576) };
}

async function setCpus(id: string, cpus: number) {
  await docker('POST', `/containers/${containerName(id)}/update`, { NanoCpus: Math.round(cpus * 1e9) });
}

export async function sample(log: { info: (m: string) => void; error: (m: unknown) => void }) {
  const ids = await runningNow(true);
  for (const id of samples.keys()) if (!ids.includes(id)) { samples.delete(id); heat.delete(id); }
  const now = Date.now();
  await Promise.all(ids.map(async id => {
    const s = await read(id).catch(() => null);
    if (!s) return;
    const prev = samples.get(id);
    const h = heat.get(id) ?? { hotSince: null, throttledAt: null };
    heat.set(id, h);
    const cpu = prev && now > prev.at ? (s.cpuNs - prev.cpuNs) / 1e6 / (now - prev.at) : 0; // in CPUs
    samples.set(id, { cpuNs: s.cpuNs, at: now, cpu, memMb: s.memMb });
    if (!prev) return;
    const quota = h.throttledAt ? LIMITS.throttleCpus : specOf(id).cpus;
    if (cpu < quota * LIMITS.cpuHot) { h.hotSince = null; return; }
    h.hotSince ??= prev.at;
    const hotFor = now - h.hotSince;
    if (!h.throttledAt && hotFor >= LIMITS.cpuThrottleAfterMs) {
      log.info(`workspace ${id}: full CPU for ${Math.round(hotFor / 60_000)} min, throttled to ${LIMITS.throttleCpus} CPU`);
      await setCpus(id, LIMITS.throttleCpus).catch(e => log.error(e));
      h.throttledAt = now;
      h.hotSince = null;
    } else if (h.throttledAt && hotFor >= LIMITS.cpuStopAfterMs) {
      log.info(`workspace ${id}: still full CPU after throttling, stopping and flagging`);
      await flag(id, `sustained full CPU (${Math.round((now - h.throttledAt) / 60_000) + Math.round(LIMITS.cpuThrottleAfterMs / 60_000)} min)`, log);
      await stop(id).catch(e => log.error(e));
    }
  }));
}

/** Flags a workspace (and bans its visitor after repeated flags). */
export async function flag(id: string, reason: string, log: { info: (m: string) => void }) {
  const owner = addFlag(id, reason);
  if (!owner) return;
  const n = flagCountSince(owner.ip_key, owner.browser, Date.now() - 86_400_000);
  if (n >= LIMITS.flagsToBan) {
    addBan('ip', owner.ip_key, `auto: ${n} abuse flags in 24 h (${reason})`, LIMITS.autoBanHours);
    if (owner.browser) addBan('browser', owner.browser, `auto: ${n} abuse flags in 24 h`, LIMITS.autoBanHours);
    log.info(`banned ${owner.ip_key} for ${LIMITS.autoBanHours} h after ${n} flags`);
  }
}

/** A flagged workspace waits out its cooldown before it can start again: the message to show, or null. */
export function cooldown(id: string): string | null {
  const f = lastFlagOf(id);
  if (!f) return null;
  const left = f.created_at + LIMITS.flagCooldownMs - Date.now();
  if (left <= 0) return null;
  return `This workspace was stopped for using all of its CPU for a long time (${f.reason}). It can start again in ${Math.ceil(left / 60_000)} min.`;
}

// ---- Disk write throttling on the workspace file system ----
let device: string | null | undefined;
/** The block device behind the workspace storage (/ws): a loop device (/dev/loopN) in the standard setup. */
async function wsDevice(): Promise<string | null> {
  if (device !== undefined) return device;
  device = null;
  if (process.env.WS_DISK_DEVICE) return (device = process.env.WS_DISK_DEVICE);
  const info = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '');
  for (const line of info.split('\n')) {
    const f = line.split(' ');
    if (f[4] !== WS.root) continue;
    const [major, minor] = (f[2] ?? '').split(':').map(Number);
    if (major === 7) device = `/dev/loop${minor}`; // loop devices: the XFS image from workspaces-host.sh
  }
  return device;
}

/** After each start: the normal CPU quota (undoes a throttle) and the disk write caps. */
export async function afterStart(id: string) {
  heat.delete(id);
  samples.delete(id);
  const dev = await wsDevice();
  const body: Record<string, unknown> = { NanoCpus: Math.round(specOf(id).cpus * 1e9) };
  if (dev && LIMITS.diskWriteMbps > 0) body.BlkioDeviceWriteBps = [{ Path: dev, Rate: Math.round(LIMITS.diskWriteMbps * 1048576) }];
  if (dev && LIMITS.diskWriteIops > 0) body.BlkioDeviceWriteIOps = [{ Path: dev, Rate: LIMITS.diskWriteIops }];
  await docker('POST', `/containers/${containerName(id)}/update`, body);
}
