// The database engines a workspace can have, and how each sidecar is set up.
import type { DbRecord } from './store.js';

export type EngineId = 'mariadb' | 'postgres' | 'mongo' | 'redis' | 'sqlite';
export type ServerEngine = Exclude<EngineId, 'sqlite'>;
export const ENGINES: EngineId[] = ['mariadb', 'postgres', 'mongo', 'redis', 'sqlite'];
export const isEngine = (v: string): v is EngineId => (ENGINES as string[]).includes(v);
export const isSql = (e: EngineId): e is 'mariadb' | 'postgres' | 'sqlite' => e === 'mariadb' || e === 'postgres' || e === 'sqlite';

const MB = 1024 * 1024;
const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
export const LIMITS = {
  memoryMb: num(process.env.RV_DB_MEMORY_MB, 256),
  cpus: num(process.env.RV_DB_CPUS, 0.5),
  pids: num(process.env.RV_DB_PIDS, 128),
  diskMb: num(process.env.RV_DB_DISK_MB, 512),
};

/** Where the SQLite database lives, inside /workspace (Laravel's default path). */
export const SQLITE_DIR = 'database';
export const SQLITE_FILE = `${SQLITE_DIR}/database.sqlite`;

export interface EngineDef {
  id: EngineId;
  name: string;
  /** Hostname on the workspace network, which is also what the app connects to. */
  host: string;
  port: number;
  image: string;
  /** Data folder inside the container. */
  data: string;
  /** Memory for this engine (MongoDB's storage engine wants a little more than the others). */
  memoryMb: number;
  env: (r: DbRecord) => string[];
  cmd?: (r: DbRecord) => string[];
  user: string;
  database: string;
}

export const DEFS: Record<ServerEngine, EngineDef> = {
  mariadb: {
    id: 'mariadb', name: 'MariaDB', host: 'mariadb', port: 3306, image: process.env.RV_DB_IMAGE_MARIADB ?? 'mariadb:11.4',
    data: '/var/lib/mysql', memoryMb: LIMITS.memoryMb, user: 'app', database: 'app',
    env: r => [`MARIADB_ROOT_PASSWORD=${r.rootPassword}`, 'MARIADB_DATABASE=app', 'MARIADB_USER=app', `MARIADB_PASSWORD=${r.password}`],
    cmd: () => [
      '--innodb-buffer-pool-size=32M', '--innodb-log-file-size=16M', '--performance-schema=OFF',
      '--max-connections=40', '--skip-name-resolve', '--key-buffer-size=4M', '--table-open-cache=200',
      '--character-set-server=utf8mb4', '--collation-server=utf8mb4_unicode_ci',
    ],
  },
  postgres: {
    id: 'postgres', name: 'PostgreSQL', host: 'postgres', port: 5432, image: process.env.RV_DB_IMAGE_POSTGRES ?? 'postgres:17-alpine',
    data: '/var/lib/postgresql/data', memoryMb: LIMITS.memoryMb, user: 'app', database: 'app',
    env: r => [`POSTGRES_PASSWORD=${r.password}`, 'POSTGRES_USER=app', 'POSTGRES_DB=app', 'PGDATA=/var/lib/postgresql/data/pgdata'],
    cmd: () => ['postgres', '-c', 'shared_buffers=32MB', '-c', 'max_connections=30', '-c', 'work_mem=2MB', '-c', 'maintenance_work_mem=16MB', '-c', 'effective_cache_size=64MB'],
  },
  mongo: {
    id: 'mongo', name: 'MongoDB', host: 'mongo', port: 27017, image: process.env.RV_DB_IMAGE_MONGO ?? 'mongo:8.0',
    data: '/data/db', memoryMb: Math.max(LIMITS.memoryMb, num(process.env.RV_DB_MONGO_MEMORY_MB, 320)), user: 'app', database: 'app',
    env: r => ['MONGO_INITDB_ROOT_USERNAME=app', `MONGO_INITDB_ROOT_PASSWORD=${r.password}`, 'MONGO_INITDB_DATABASE=app'],
    // Small journal files (100 MB each by default) and index builds allowed on a small disk.
    cmd: () => [
      'mongod', '--wiredTigerCacheSizeGB', '0.25', '--quiet', '--wiredTigerEngineConfigString', 'log=(file_max=16MB)',
      '--setParameter', 'diagnosticDataCollectionEnabled=false', '--setParameter', 'indexBuildMinAvailableDiskSpaceMB=32',
    ],
  },
  redis: {
    id: 'redis', name: 'Redis', host: 'redis', port: 6379, image: process.env.RV_DB_IMAGE_REDIS ?? 'redis:7.4-alpine',
    data: '/data', memoryMb: LIMITS.memoryMb, user: 'default', database: '0',
    env: () => [],
    cmd: r => ['redis-server', '--requirepass', r.password, '--maxmemory', '96mb', '--maxmemory-policy', 'noeviction', '--appendonly', 'yes', '--save', '300 10'],
  },
};

export const NAMES: Record<EngineId, string> = { mariadb: 'MariaDB', postgres: 'PostgreSQL', mongo: 'MongoDB', redis: 'Redis', sqlite: 'SQLite' };

export const containerName = (ws: string, e: ServerEngine) => `rvw-${ws}-${e}`;
export const networkName = (ws: string) => `rvw-${ws}`;

/** What the person's app uses to connect (hostnames on the workspace network). */
export function connection(r: DbRecord) {
  if (r.engine === 'sqlite') {
    const path = `/workspace/${SQLITE_FILE}`;
    return { host: '', port: 0, user: '', password: '', database: path, url: `file:${path}` };
  }
  const d = DEFS[r.engine];
  const pw = r.password;
  const url = {
    mariadb: `mysql://app:${pw}@mariadb:3306/app`,
    postgres: `postgresql://app:${pw}@postgres:5432/app`,
    mongo: `mongodb://app:${pw}@mongo:27017/app?authSource=admin`,
    redis: `redis://default:${pw}@redis:6379/0`,
  }[r.engine];
  return { host: d.host, port: d.port, user: d.user, password: pw, database: d.database, url };
}

/** Lines for .env (no "export") and for /workspace/.runverse/env.sh (with "export"). */
export function envVars(list: DbRecord[]): [string, string][] {
  const by = Object.fromEntries(list.map(r => [r.engine, r])) as Partial<Record<EngineId, DbRecord>>;
  const vars: [string, string][] = [];
  // Laravel's DB_* and the generic DATABASE_URL point at the first SQL database: MariaDB, then PostgreSQL, then SQLite.
  const main = by.mariadb ?? by.postgres ?? by.sqlite;
  if (main) {
    const c = connection(main);
    if (main.engine === 'sqlite') {
      vars.push(['DB_CONNECTION', 'sqlite'], ['DB_DATABASE', c.database], ['DATABASE_URL', `sqlite:///${c.database}`]);
    } else {
      vars.push(
        ['DB_CONNECTION', main.engine === 'mariadb' ? 'mysql' : 'pgsql'], ['DB_HOST', c.host], ['DB_PORT', String(c.port)],
        ['DB_DATABASE', c.database], ['DB_USERNAME', c.user], ['DB_PASSWORD', c.password], ['DATABASE_URL', c.url],
      );
    }
  }
  if (by.mariadb) vars.push(['MARIADB_URL', connection(by.mariadb).url]);
  if (by.postgres) vars.push(['POSTGRES_URL', connection(by.postgres).url]);
  if (by.sqlite) vars.push(['SQLITE_PATH', connection(by.sqlite).database]);
  if (by.mongo) {
    const c = connection(by.mongo);
    vars.push(['MONGO_URL', c.url], ['MONGODB_URI', c.url]);
  }
  if (by.redis) {
    const c = connection(by.redis);
    vars.push(['REDIS_URL', c.url], ['REDIS_HOST', 'redis'], ['REDIS_PORT', '6379'], ['REDIS_PASSWORD', c.password]);
  }
  return vars;
}

export const MARK_START = '# >>> runverse databases (managed by the Databases panel)';
export const MARK_END = '# <<< runverse databases';

export function envSh(list: DbRecord[]) {
  const lines = envVars(list).map(([k, v]) => `export ${k}='${v}'`);
  return ['# Written by Runverse: connection settings for this workspace\'s databases.', '# Sourced by the workspace shell. Changes here are overwritten.', ...lines, ''].join('\n');
}

export function dotenvSnippet(list: DbRecord[]) {
  return [MARK_START, ...envVars(list).map(([k, v]) => `${k}=${v}`), MARK_END].join('\n');
}

/**
 * Puts the variables into an existing .env: keys already there (even commented out, like Laravel's
 * "# DB_HOST=127.0.0.1") are replaced in place, so the first definition is the right one; the rest
 * go into a marked block at the end. Removing every engine removes the block.
 */
export function mergeDotenv(current: string, list: DbRecord[]): string {
  const vars = envVars(list);
  const keys = new Set(vars.map(([k]) => k));
  const value = new Map(vars);
  // Drop the old managed block first.
  let text = current.replace(new RegExp(`\\n?${escape(MARK_START)}[\\s\\S]*?${escape(MARK_END)}\\n?`), '\n');
  const done = new Set<string>();
  text = text.split('\n').map(line => {
    const m = /^\s*#?\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (!m || !keys.has(m[1]) || done.has(m[1])) return line;
    done.add(m[1]);
    return `${m[1]}=${value.get(m[1])}`;
  }).join('\n');
  const rest = vars.filter(([k]) => !done.has(k));
  text = text.replace(/\n+$/, '');
  if (rest.length) text += `${text ? '\n\n' : ''}${MARK_START}\n${rest.map(([k, v]) => `${k}=${v}`).join('\n')}\n${MARK_END}`;
  return text + '\n';
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export { MB };
