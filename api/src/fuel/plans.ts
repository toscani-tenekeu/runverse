// The hosted plans, their prices and limits. Everything here is decided on the server: the browser only
// ever sends a plan id, never a price or a limit.

export type PlanId = 'r1' | 'r2' | 'r3';
/** Who pays for usage: a KmerHosting account (its plan) or the anonymous demo (one allowance per address). */
export type Tier = PlanId | 'anon';

export interface Size { id: string; cpus: number; memoryMb: number; label: string }

/** Project sizes a signed-in account can pick, smallest first. */
export const SIZES: Size[] = [
  { id: '1x1', cpus: 1, memoryMb: 1024, label: '1 vCPU, 1 GB' },
  { id: '1x2', cpus: 1, memoryMb: 2048, label: '1 vCPU, 2 GB' },
  { id: '2x4', cpus: 2, memoryMb: 4096, label: '2 vCPU, 4 GB' },
  { id: '4x8', cpus: 4, memoryMb: 8192, label: '4 vCPU, 8 GB' },
  { id: '6x12', cpus: 6, memoryMb: 12288, label: '6 vCPU, 12 GB' },
];
export const sizeById = (id: string | null | undefined) => SIZES.find(s => s.id === id);

export interface Plan {
  id: Tier;
  name: string;
  /** Monthly price in millionths of a US dollar (0: free). */
  priceMicros: number;
  /** Fuel given each period: per UTC day (daily) or per paid month. */
  allowance: number;
  period: 'day' | 'month';
  maxCpus: number;
  maxMemoryMb: number;
  diskMb: number;
  kept: number;
  running: number;
  idleMinutes: number;
  dbMemoryMb: number;
  dbDiskMb: number;
  topups: boolean;
}

export const PLANS: Record<Tier, Plan> = {
  anon: {
    id: 'anon', name: 'Anonymous demo', priceMicros: 0, allowance: 20, period: 'day',
    // The demo keeps the install-wide limits it always had (WS_*, LIMIT_*): these are not used for it.
    maxCpus: 0, maxMemoryMb: 0, diskMb: 0, kept: 0, running: 0, idleMinutes: 0, dbMemoryMb: 0, dbDiskMb: 0, topups: false,
  },
  r1: {
    id: 'r1', name: 'Runverse 1', priceMicros: 0, allowance: 50, period: 'day',
    maxCpus: 1, maxMemoryMb: 1024, diskMb: 3072, kept: 10, running: 2, idleMinutes: 30, dbMemoryMb: 256, dbDiskMb: 512, topups: false,
  },
  r2: {
    id: 'r2', name: 'Runverse 2', priceMicros: 6_000_000, allowance: 9000, period: 'month',
    maxCpus: 2, maxMemoryMb: 4096, diskMb: 10240, kept: 25, running: 3, idleMinutes: 120, dbMemoryMb: 512, dbDiskMb: 2048, topups: true,
  },
  r3: {
    id: 'r3', name: 'Runverse 3', priceMicros: 25_000_000, allowance: 45000, period: 'month',
    maxCpus: 6, maxMemoryMb: 12288, diskMb: 30720, kept: 100, running: 6, idleMinutes: 240, dbMemoryMb: 1024, dbDiskMb: 5120, topups: true,
  },
};

export const isPlan = (v: unknown): v is PlanId => v === 'r1' || v === 'r2' || v === 'r3';
export const isPaid = (p: Tier) => p === 'r2' || p === 'r3';
export const rank = (p: Tier) => ({ anon: -1, r1: 0, r2: 1, r3: 2 })[p];

/** Sizes the plan allows. */
export const sizesFor = (p: PlanId) => SIZES.filter(s => s.cpus <= PLANS[p].maxCpus && s.memoryMb <= PLANS[p].maxMemoryMb);
/** The size a project runs at: the one picked, cut down to what the plan allows. */
export function effectiveSize(p: PlanId, picked: string | null | undefined): Size {
  const allowed = sizesFor(p);
  return allowed.find(s => s.id === picked) ?? allowed[allowed.length - 1] ?? SIZES[0];
}
/** New projects start at the smallest size: it burns the least fuel. */
export const DEFAULT_SIZE = SIZES[0].id;

/** A paid month: same day next month (31 Jan -> 28/29 Feb), in UTC. */
export function addMonth(at: number): number {
  const d = new Date(at);
  const day = d.getUTCDate();
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(day, last));
  return next.getTime();
}

export const DAY_MS = 86_400_000;
/** The renewal can be paid this long before the period ends. */
export const RENEW_WINDOW_MS = 7 * DAY_MS;
/** After the period ends without payment, the plan stays this long (no monthly fuel), then becomes Runverse 1. */
export const GRACE_MS = 3 * DAY_MS;

export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
export const nextUtcMidnight = (at: number) => Date.UTC(new Date(at).getUTCFullYear(), new Date(at).getUTCMonth(), new Date(at).getUTCDate() + 1);

// ---- The formula ----
/** Fuel = vCPU-minutes used + 20 x GB-hours of memory reserved + 50 x GB sent to the internet. In milli-fuel. */
export function fuelMilli(u: { cpuMs: number; memMbMs: number; egressBytes: number }): number {
  const vcpuMinutes = u.cpuMs / 60_000;
  const gbHours = u.memMbMs / 1024 / 3_600_000;
  const gb = u.egressBytes / 1e9;
  return Math.round((vcpuMinutes + 20 * gbHours + 50 * gb) * 1000);
}
