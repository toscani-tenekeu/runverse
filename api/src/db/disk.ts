// Data storage for the sidecars, with a hard size cap.
//
// Docker volumes have no size limit on ext4 hosts, so by default (RV_DB_DISK=loop) each sidecar gets a
// file-backed ext4 image on the host (RV_DB_DISK_DIR, default /var/lib/runverse/db-disks), loop-mounted
// while the database runs. A full disk makes the database refuse writes instead of filling the server.
// RV_DB_DISK=volume uses plain named volumes instead (no cap), for hosts where loop devices are not available.
// The host commands run through a short-lived privileged helper that enters the host's mount namespace.
import * as docker from './docker.js';
import { DbError } from './errors.js';

export const MODE = (process.env.RV_DB_DISK ?? 'loop') === 'volume' ? 'volume' : 'loop';
const DIR = process.env.RV_DB_DISK_DIR ?? '/var/lib/runverse/db-disks';
const HELPER = process.env.RV_DB_HELPER_IMAGE ?? 'alpine:3.20';

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const paths = (name: string) => ({ img: `${DIR}/${name}.img`, mnt: `${DIR}/mnt/${name}` });

async function onHost(name: string, script: string): Promise<string> {
  if (!(await docker.imageExists(HELPER))) await docker.pull(HELPER);
  const { code, output } = await docker.runOnce(`rvdb-disk-${name}`, {
    Image: HELPER,
    Cmd: ['nsenter', '-t', '1', '-m', '--', 'sh', '-c', `set -e\n${script}`],
    Labels: { 'runverse.role': 'db-disk-helper' },
    HostConfig: { Privileged: true, PidMode: 'host', NetworkMode: 'none' },
  }, 120_000);
  if (code !== 0) throw new DbError(`Could not prepare the database disk: ${output.trim().split('\n').pop() ?? `exit ${code}`}`, 500);
  return output;
}

/** The bind-mount source for the container (loop mode), or the volume name (volume mode). */
export function mountFor(name: string, target: string) {
  return MODE === 'volume'
    ? { Type: 'volume', Source: `${name}-data`, Target: target }
    : { Type: 'bind', Source: `${paths(name).mnt}/data`, Target: target };
}

/** Creates the image the first time, then makes sure it is mounted. */
export async function ensure(name: string, sizeMb: number) {
  if (MODE === 'volume') return;
  const { img, mnt } = paths(name);
  await onHost(name, [
    `mkdir -p ${q(mnt)}`,
    `if [ ! -f ${q(img)} ]; then truncate -s ${Math.round(sizeMb)}M ${q(img)}; mkfs.ext4 -q -F -m 0 -L rvdb ${q(img)}; fi`,
    `mountpoint -q ${q(mnt)} || mount -o loop,nodev,nosuid ${q(img)} ${q(mnt)}`,
    `mkdir -p ${q(mnt)}/data`,
  ].join('\n'));
}

/** Makes a stopped database's disk bigger (ext4 grows offline; it never shrinks). */
export async function grow(name: string, sizeMb: number) {
  if (MODE === 'volume') return;
  const { img, mnt } = paths(name);
  await onHost(name, [
    `[ -f ${q(img)} ] || exit 0`,
    `want=$((${Math.round(sizeMb)} * 1048576))`,
    `[ "$(stat -c %s ${q(img)})" -lt "$want" ] || exit 0`,
    `if mountpoint -q ${q(mnt)}; then umount ${q(mnt)}; fi`,
    `truncate -s ${Math.round(sizeMb)}M ${q(img)}`,
    `e2fsck -f -y ${q(img)} >/dev/null 2>&1 || true`,
    `resize2fs ${q(img)} >/dev/null 2>&1`,
  ].join('\n'));
}

/** Unmounts (the database must be stopped). Keeps the data. */
export async function release(name: string) {
  if (MODE === 'volume') return;
  const { mnt } = paths(name);
  await onHost(name, `if mountpoint -q ${q(mnt)}; then umount ${q(mnt)} || umount -l ${q(mnt)}; fi`);
}

/** Deletes the data for good. */
export async function destroy(name: string) {
  if (MODE === 'volume') return docker.removeVolume(`${name}-data`);
  const { img, mnt } = paths(name);
  await onHost(name, [
    `if mountpoint -q ${q(mnt)}; then umount ${q(mnt)} || umount -l ${q(mnt)}; fi`,
    `rm -f ${q(img)}`,
    `rmdir ${q(mnt)} 2>/dev/null || true`,
  ].join('\n'));
}

/** Used and total MB of a mounted disk, measured from inside the running database container. */
export function usageFromDf(output: string): { usedMb: number; sizeMb: number } | null {
  const line = output.trim().split('\n').pop()?.trim().split(/\s+/);
  if (!line || line.length < 4) return null;
  const size = Number(line[1]), used = Number(line[2]);
  return Number.isFinite(size) && Number.isFinite(used) ? { usedMb: Math.round(used / 1024), sizeMb: Math.round(size / 1024) } : null;
}

const ID = /^[a-z0-9]{8}$/;

/**
 * Deletes every database disk of a workspace (images and mount points, whatever engines it had), in one
 * helper run. Safe to call again. Returns what it removed.
 */
export async function destroyWorkspace(ws: string): Promise<string[]> {
  if (!ID.test(ws)) return [];
  if (MODE === 'volume') {
    const removed: string[] = [];
    for (const v of await docker.listVolumes(`rvw-${ws}-`)) {
      if (!new RegExp(`^rvw-${ws}-[a-z]+-data$`).test(v)) continue;
      await docker.removeVolume(v);
      removed.push(`volume ${v}`);
    }
    return removed;
  }
  const out = await onHost(`rvw-${ws}-all`, [
    `for m in ${q(DIR)}/mnt/rvw-${ws}-*; do [ -e "$m" ] || continue`,
    '  if mountpoint -q "$m"; then umount "$m" || umount -l "$m"; echo "unmounted $m"; fi',
    '  rmdir "$m" 2>/dev/null || rm -rf "$m"; echo "removed $m"',
    'done',
    `for f in ${q(DIR)}/rvw-${ws}-*.img; do [ -e "$f" ] || continue; rm -f "$f"; echo "removed $f"; done`,
  ].join('\n'));
  return out.split('\n').map(l => l.trim()).filter(l => /^(unmounted|removed) /.test(l));
}

/** Workspace ids that have database disks (images, mount points or volumes) on this host. */
export async function workspacesWithDisks(): Promise<string[]> {
  const ids = new Set<string>();
  const add = (name: string) => { const m = /^rvw-([a-z0-9]{8})-[a-z]+(\.img|-data)?$/.exec(name); if (m) ids.add(m[1]); };
  if (MODE === 'volume') {
    for (const v of await docker.listVolumes('rvw-')) add(v);
  } else {
    const out = await onHost('list', `mkdir -p ${q(DIR)}/mnt; ls -1 ${q(DIR)} ${q(DIR)}/mnt`);
    for (const l of out.split('\n')) add(l.trim());
  }
  return [...ids];
}

