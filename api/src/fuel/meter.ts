import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bridgeName } from '../workspace/config.js';
import type { Ledger, Usage } from './ledger.js';
import { fuelMilli } from './plans.js';

// Metering of running projects, every FUEL_METER_SECONDS (60 s).
//
// For each running project: its workspace container and its database sidecars.
//  - CPU: Docker's cumulative CPU time of each container (cgroup), the difference since the last reading.
//  - Memory reserved: each container's memory limit, for the time since the last reading.
//  - Data sent to the internet: the project's own bridge (rvw<id>) counts in rx_bytes what its containers hand
//    to the host to be routed out. Traffic between the project and its databases is switched inside the bridge
//    and never reaches that counter, so it is not charged. Plus what the project's previews send to visitors
//    (counted by the preview proxy, which sits on the bridge and so is not in rx_bytes either).
//
// The last counters are stored with the burn in one SQLite transaction: a restart of the API (or a crash
// between readings) never charges anything twice. A container seen for the first time is charged from its
// start when it started within the last two readings; otherwise only from now on.

export interface ContainerReading { id: string; startedAt: string; cpuNs: number; memoryBytes: number }
export interface MeterSource {
  /** Running projects. */
  running(): Promise<string[]>;
  /** The project's running containers (workspace and databases) with their counters. */
  containers(ws: string): Promise<ContainerReading[]>;
  /** The bridge's rx_bytes, or null when it cannot be read. */
  bridgeRx(ws: string): Promise<number | null>;
}

export function hostNet(dir: string) {
  return async (ws: string) => {
    const text = await readFile(join(dir, bridgeName(ws), 'statistics', 'rx_bytes'), 'utf8').catch(() => null);
    const n = text === null ? NaN : Number(text.trim());
    return Number.isFinite(n) ? n : null;
  };
}

export function meter(ledger: Ledger, source: MeterSource, accountOf: (ws: string) => string | null, intervalMs: number) {
  const preview = new Map<string, number>();
  const maxGap = 5 * intervalMs;

  return {
    previewBytes(ws: string, n: number) { preview.set(ws, (preview.get(ws) ?? 0) + n); },

    /** One reading of every running project. Returns the accounts whose tank is now empty. */
    async tick(now = Date.now()): Promise<{ charged: Map<string, number>; empty: Set<string> }> {
      const charged = new Map<string, number>();
      const empty = new Set<string>();
      for (const ws of await source.running()) {
        const account = accountOf(ws);
        if (!account) continue;
        ledger.ensureAccount(account, '', now); // an anonymous address seen for the first time gets its allowance
        const readings = await source.containers(ws).catch(() => [] as ContainerReading[]);
        const rx = await source.bridgeRx(ws);
        const sets: [string, string, number, number][] = [];
        const u: Usage = { cpuMs: 0, memMbMs: 0, egressBytes: 0 };
        for (const c of readings) {
          const key = `c:${c.id}`;
          const prev = ledger.meter.get(key);
          let dt: number, dCpu: number;
          if (prev && prev.started === c.startedAt) {
            dt = now - prev.at;
            dCpu = Math.max(0, c.cpuNs - prev.value);
          } else {
            // New (or restarted) container: from its start, if that is recent; else just a baseline.
            const since = now - Date.parse(c.startedAt);
            if (Number.isFinite(since) && since >= 0 && since <= 2 * intervalMs) { dt = since; dCpu = c.cpuNs; } else { dt = 0; dCpu = 0; }
          }
          dt = Math.min(Math.max(0, dt), maxGap);
          u.cpuMs += dCpu / 1e6;
          u.memMbMs += (c.memoryBytes / 1048576) * dt;
          sets.push([key, c.startedAt, c.cpuNs, now]);
        }
        if (rx !== null) {
          const key = `n:${ws}`;
          const prev = ledger.meter.get(key);
          // The counter starts again when the bridge is made again (or the host restarts).
          if (prev) u.egressBytes += rx >= prev.value ? rx - prev.value : rx;
          sets.push([key, 'bridge', rx, now]);
        }
        u.egressBytes += preview.get(ws) ?? 0;
        preview.delete(ws);
        const milli = fuelMilli(u);
        const r = ledger.tx(() => {
          for (const s of sets) ledger.meter.set(...s);
          if (milli <= 0) return null;
          ledger.addUsage(account, ws, u, milli, now);
          return ledger.burn(account, milli, `m:${ws}:${now}`, now);
        });
        if (r) charged.set(account, (charged.get(account) ?? 0) + r.taken);
        if (r && (r.short > 0 || r.left <= 0)) empty.add(account);
        else if (!r && ledger.balances(account, now).total <= 0) empty.add(account);
      }
      ledger.meter.purge(now - 7 * 86_400_000);
      return { charged, empty };
    },
  };
}
