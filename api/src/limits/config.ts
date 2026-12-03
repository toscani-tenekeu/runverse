// Fair sharing and abuse limits for an open Runverse (sign-in off, many anonymous visitors on one host).
// Every number can be changed in .env; the defaults come from measurements on a 6-CPU / 12 GB host
// (numbers in PR "Capacity, fair sharing and abuse limits").
const env = process.env;
const num = (name: string, d: number) => {
  const v = env[name];
  return v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d;
};
const flag = (name: string, d: boolean) => {
  const v = (env[name] ?? '').toLowerCase();
  return v ? ['1', 'true', 'on', 'yes'].includes(v) : d;
};

export const LIMITS = {
  // ---- Client identity ----
  /** IPv6 visitors are counted per network of this size (a home or a server usually gets a whole /64). */
  ipv6Prefix: num('LIMIT_IPV6_PREFIX', 64),

  // ---- Waiting room ----
  /** Most people waiting for a slot; past that, starting says "too busy, try later". */
  queueMax: num('WS_QUEUE_MAX', 100),
  /** A queued start that is not polled for this long is dropped (the tab was closed). */
  queueStaleMs: num('WS_QUEUE_STALE_SECONDS', 45) * 1000,
  /** New starts wait while the host has less memory available than this (MiB), even with free slots. */
  minFreeMb: num('WS_MIN_FREE_MB', 1500),

  // ---- Idle timeout: shrinks as slots fill up ----
  idleMinutes: num('WS_IDLE_MINUTES', 30),
  /** Occupancy (running / slots) at which the timeout drops to idleBusyMinutes, then idleFullMinutes. */
  idleBusyAt: num('WS_IDLE_BUSY_AT', 0.7),
  idleBusyMinutes: num('WS_IDLE_BUSY_MINUTES', 10),
  idleFullAt: num('WS_IDLE_FULL_AT', 0.9),
  idleFullMinutes: num('WS_IDLE_FULL_MINUTES', 5),
  /** While someone waits, the longest-idle workspace idle at least this long gives up its slot. */
  idleQueueMinutes: num('WS_IDLE_QUEUE_MINUTES', 5),
  /** The editor heartbeat only counts when the visitor typed, clicked or scrolled within this many minutes. */
  heartbeatInteractionMinutes: num('WS_HEARTBEAT_INTERACTION_MINUTES', 10),

  // ---- Per visitor (IP or IPv6 /64, and browser id) ----
  runningPerVisitor: num('LIMIT_RUNNING_PER_VISITOR', 2),
  workspacesPerVisitor: num('LIMIT_WORKSPACES_PER_VISITOR', 10),
  dbRunningPerWorkspace: num('LIMIT_DB_RUNNING_PER_WORKSPACE', 2),
  terminalsPerWorkspace: num('LIMIT_TERMINALS_PER_WORKSPACE', 6),
  /** Snippet runs and one-shot terminal commands (Piston) in flight at once, per visitor and in total. */
  runsInFlightPerVisitor: num('LIMIT_RUNS_IN_FLIGHT_PER_VISITOR', 2),
  runsInFlightTotal: num('LIMIT_RUNS_IN_FLIGHT_TOTAL', 24),
  /** New projects being made at once (each unpacks a template and sets a disk quota); others wait their turn. */
  createsInFlight: num('LIMIT_CREATES_IN_FLIGHT', 3),

  // ---- Request rates per route class, per visitor: requests per minute and burst ----
  rates: {
    create: { perMinute: num('RATE_CREATE_PER_MINUTE', 3), burst: num('RATE_CREATE_BURST', 5) },
    start: { perMinute: num('RATE_START_PER_MINUTE', 20), burst: num('RATE_START_BURST', 30) },
    run: { perMinute: num('RATE_RUN_PER_MINUTE', 20), burst: num('RATE_RUN_BURST', 20) },
    files: { perMinute: num('RATE_FILES_PER_MINUTE', 300), burst: num('RATE_FILES_BURST', 200) },
    db: { perMinute: num('RATE_DB_PER_MINUTE', 120), burst: num('RATE_DB_BURST', 100) },
    other: { perMinute: num('RATE_OTHER_PER_MINUTE', 600), burst: num('RATE_OTHER_BURST', 300) },
  },

  // ---- CPU abuse (crypto mining): sustained full use of the CPU quota ----
  /** Share of the workspace's CPU quota that counts as "full" (0.9 = 90 %). */
  cpuHot: num('ABUSE_CPU_HOT', 0.9),
  /** Full CPU for this long: the workspace is throttled to throttleCpus. */
  cpuThrottleAfterMs: num('ABUSE_CPU_MINUTES', 10) * 60_000,
  throttleCpus: num('ABUSE_THROTTLE_CPUS', 0.25),
  /** Still full (of the smaller quota) this long after throttling: stopped and flagged. */
  cpuStopAfterMs: num('ABUSE_CPU_STOP_MINUTES', 10) * 60_000,
  /** A flagged workspace can't start again for this long. */
  flagCooldownMs: num('ABUSE_FLAG_COOLDOWN_MINUTES', 60) * 60_000,
  /** This many flags from one visitor within a day bans them for banHours. */
  flagsToBan: num('ABUSE_FLAGS_TO_BAN', 2),
  autoBanHours: num('ABUSE_BAN_HOURS', 24),
  cpuSampleMs: num('ABUSE_CPU_SAMPLE_SECONDS', 20) * 1000,

  // ---- Disk: write throughput of a workspace on the workspace file system (0: no cap) ----
  diskWriteMbps: num('WS_DISK_WRITE_MBPS', 60),
  diskWriteIops: num('WS_DISK_WRITE_IOPS', 2000),

  // ---- Turnstile on "New project" (off unless both keys are set) ----
  turnstile: {
    siteKey: env.TURNSTILE_SITE_KEY ?? '',
    secret: env.TURNSTILE_SECRET ?? '',
    get enabled() { return !!(this.siteKey && this.secret) && flag('TURNSTILE', true); },
  },

  /** Admin endpoint for scripts/rv-admin.sh, on the API container's own loopback only. */
  adminPort: num('ADMIN_PORT', 3002),
};
