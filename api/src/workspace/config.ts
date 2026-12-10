import { hostname } from 'node:os';

// Project workspaces: one sandboxed container per workspace (see docs in scripts/workspaces.sh).
const env = process.env;
const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export const WS = {
  enabled: ['true', '1', 'on', 'yes'].includes((env.WORKSPACES ?? 'false').toLowerCase()),
  /** Workspace storage as the API sees it (a bind mount of hostRoot). */
  root: env.WS_ROOT ?? '/ws',
  /** The same folder on the Docker host: an XFS file system mounted with prjquota. */
  hostRoot: env.WS_HOST_ROOT ?? '/var/lib/runverse-ws',
  image: env.WS_IMAGE ?? 'runverse-workspace:latest',
  helperImage: env.WS_HELPER_IMAGE ?? 'runverse-ws-helper:latest',
  runtime: env.WS_RUNTIME ?? 'runsc', // gVisor
  /** Several Runverse installs can share one Docker host: each names and labels its own containers. */
  instance: env.WS_INSTANCE ?? 'runverse',
  memoryMb: num(env.WS_MEMORY_MB, 2048),
  cpus: num(env.WS_CPUS, 1),
  diskMb: num(env.WS_DISK_MB, 3072),
  inodes: num(env.WS_INODES, 400_000),
  processes: num(env.WS_PROCESSES, 512),
  tmpMb: num(env.WS_TMP_MB, 512),
  maxRunning: num(env.WS_MAX_RUNNING, 12),
  idleMs: num(env.WS_IDLE_MINUTES, 30) * 60_000,
  createsPerHour: num(env.WS_CREATES_PER_HOUR, 10),
  /** Where a dev server is shown: {id} and {port} are filled in. */
  previewUrl: env.WS_PREVIEW_URL ?? 'https://rv-{id}-{port}.host77.kmerhosting.com',
  /** Runverse's own origin (https://runverse.example.com): the only other page allowed to frame a preview. */
  appOrigin: (env.WS_APP_ORIGIN ?? '').trim().replace(/\/+$/, ''),
  previewPort: num(env.WS_PREVIEW_LISTEN_PORT, 3001),
  /** The API's own container, connected to each running workspace's network to reach its dev servers. */
  apiContainer: env.WS_API_CONTAINER ?? hostname(),
  dns: (env.WS_DNS ?? '1.1.1.1,8.8.8.8').split(',').map(s => s.trim()).filter(Boolean),
};

export const containerName = (id: string) => `${WS.instance}-ws-${id}`;

/**
 * Is this Docker object (by its labels) one of this install's? Installs sharing a Docker host each have their
 * own WS_INSTANCE. Objects without the label (database sidecars made before 1.1.1, stray rvw-* objects)
 * belong to the default install, "runverse".
 */
export const owned = (labels: Record<string, string> | null | undefined) => {
  const instance = labels?.['runverse.ws.instance'];
  return instance ? instance === WS.instance : WS.instance === 'runverse';
};
// Database sidecars (added by the databases feature) join this network under these names.
export const networkName = (id: string) => `rvw-${id}`;
export const bridgeName = (id: string) => `rvw${id}`; // Linux limit: 15 characters; the firewall matches "rvw*"

/**
 * Every workspace keeps one /28 out of 10.192.0.0/10 for its whole life, so addresses never change:
 * .1 gateway, .2 the workspace, .3 the API (preview proxy), .10-.13 database sidecars.
 * gVisor can't reach Docker's internal DNS, so those names are written into /etc/hosts instead.
 */
export function subnet(net: number) {
  const base = (10 << 24) + (192 << 16) + net * 16;
  const ip = (n: number) => { const v = base + n; return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.'); };
  return { cidr: `${ip(0)}/28`, gateway: ip(1), workspace: ip(2), api: ip(3), ip };
}
export const NET_COUNT = 1 << 18;
export const SERVICES: Record<string, number> = { mariadb: 10, mysql: 10, postgres: 11, mongo: 12, redis: 13 };

export function previewUrl(id: string, port: number) {
  return WS.previewUrl.replace('{id}', id).replace('{port}', String(port));
}

/** Matches a preview host name: returns the workspace and port it points to. */
const previewHost = (() => {
  const host = new URL(WS.previewUrl.replace('{id}', 'xidx').replace('{port}', '1234')).hostname;
  const esc = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('xidx', '([a-z0-9]{8})').replace('1234', '(\\d{2,5})');
  return new RegExp(`^${esc}$`, 'i');
})();
export function parsePreviewHost(host: string | undefined): { id: string; port: number } | null {
  const m = host && previewHost.exec(host.replace(/:\d+$/, ''));
  if (!m) return null;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? { id: m[1].toLowerCase(), port } : null;
}

/** Origins the preview is served from, for frameworks that check them (Django's CSRF_TRUSTED_ORIGINS). */
export const previewOrigins = () => {
  const u = new URL(WS.previewUrl.replace('{id}', 'xidx').replace('{port}', '1234'));
  return `${u.protocol}//*.${u.host.split('.').slice(1).join('.')}`;
};
