// Predefined one-click commands per engine. Each lists what it runs, so the panel can show it first.
import { fail } from './errors.js';
import type { EngineId } from './engines.js';

export interface Param { name: string; label: string; kind: 'name' | 'password' | 'table' | 'text'; placeholder?: string }
export interface CommandDef {
  id: string;
  label: string;
  description: string;
  group: 'Inspect' | 'Manage' | 'Danger';
  danger?: boolean;
  params?: Param[];
  /** What runs, with {param} placeholders (SQL statements, a Mongo command, or Redis command lines). */
  run: (p: Record<string, string>, ctx: { db: string }) => string[];
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const name = (v: string | undefined, what: string) => { if (!v || !NAME.test(v)) fail(`${what}: use letters, digits and _ (start with a letter).`); return v!; };
const pw = (v: string | undefined) => { if (!v || v.length < 6 || v.length > 100 || /['"\\\n]/.test(v)) fail('Password: 6 to 100 characters, no quotes or backslashes.'); return v!; };
const tableName = (v: string | undefined) => { if (!v || v.length > 128 || /[`"\\\n;]/.test(v)) fail('Pick a table.'); return v!; };

const mariadb: CommandDef[] = [
  { id: 'tables', group: 'Inspect', label: 'List tables', description: 'Tables and views of this database.', run: () => ['SHOW FULL TABLES'] },
  { id: 'sizes', group: 'Inspect', label: 'Table sizes', description: 'Rows and disk space per table.',
    run: () => ['SELECT table_name AS `table`, table_rows AS `rows`, ROUND((data_length + index_length) / 1024 / 1024, 2) AS size_mb FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY data_length + index_length DESC'] },
  { id: 'dbsize', group: 'Inspect', label: 'Database sizes', description: 'Space used by each database.',
    run: () => ["SELECT table_schema AS `database`, ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS size_mb FROM information_schema.tables WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys') GROUP BY table_schema"] },
  { id: 'processlist', group: 'Inspect', label: 'Show processlist', description: 'Connections and the queries they run.', run: () => ['SHOW FULL PROCESSLIST'] },
  { id: 'status', group: 'Inspect', label: 'Server status', description: 'Version, uptime and connection counters.',
    run: () => ["SELECT VERSION() AS version, @@max_connections AS max_connections, @@innodb_buffer_pool_size / 1024 / 1024 AS buffer_pool_mb", "SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime','Threads_connected','Questions','Slow_queries','Bytes_received','Bytes_sent')"] },
  { id: 'users', group: 'Inspect', label: 'List users', description: 'Accounts that can sign in.', run: () => ['SELECT user, host FROM mysql.user ORDER BY user'] },
  { id: 'create-db', group: 'Manage', label: 'Create database', description: 'A new empty database.', params: [{ name: 'name', label: 'Database name', kind: 'name', placeholder: 'shop' }],
    run: p => [`CREATE DATABASE \`${name(p.name, 'Database name')}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`] },
  { id: 'create-user', group: 'Manage', label: 'Create user', description: 'A user with all rights on one database.',
    params: [{ name: 'user', label: 'User name', kind: 'name', placeholder: 'shop_user' }, { name: 'password', label: 'Password', kind: 'password' }, { name: 'database', label: 'Database', kind: 'name', placeholder: 'app' }],
    run: p => [`CREATE USER '${name(p.user, 'User name')}'@'%' IDENTIFIED BY '${pw(p.password)}'`, `GRANT ALL PRIVILEGES ON \`${name(p.database, 'Database')}\`.* TO '${p.user}'@'%'`, 'FLUSH PRIVILEGES'] },
  { id: 'optimize', group: 'Manage', label: 'Optimize table', description: 'Rebuilds a table to reclaim space.', params: [{ name: 'table', label: 'Table', kind: 'table' }],
    run: p => [`OPTIMIZE TABLE \`${tableName(p.table)}\``] },
  { id: 'truncate', group: 'Danger', danger: true, label: 'Truncate table', description: 'Deletes every row of a table.', params: [{ name: 'table', label: 'Table', kind: 'table' }],
    run: p => ['SET FOREIGN_KEY_CHECKS = 0', `TRUNCATE TABLE \`${tableName(p.table)}\``, 'SET FOREIGN_KEY_CHECKS = 1'] },
  { id: 'reset', group: 'Danger', danger: true, label: 'Reset database', description: 'Drops every table and view of this database.',
    run: (_, { db }) => [`DROP DATABASE \`${name(db, 'Database')}\``, `CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`] },
];

const postgres: CommandDef[] = [
  { id: 'tables', group: 'Inspect', label: 'List tables', description: 'Tables and views outside the system schemas.',
    run: () => ["SELECT table_schema AS schema, table_name AS name, table_type AS type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1, 2"] },
  { id: 'sizes', group: 'Inspect', label: 'Table sizes', description: 'Estimated rows and disk space per table.',
    run: () => ["SELECT relname AS table, n_live_tup AS rows, pg_size_pretty(pg_total_relation_size(relid)) AS size FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC"] },
  { id: 'dbsize', group: 'Inspect', label: 'Database sizes', description: 'Space used by each database.',
    run: () => ['SELECT datname AS database, pg_size_pretty(pg_database_size(datname)) AS size FROM pg_database WHERE NOT datistemplate ORDER BY pg_database_size(datname) DESC'] },
  { id: 'processlist', group: 'Inspect', label: 'Show activity', description: 'Connections and what they run (pg_stat_activity).',
    run: () => ["SELECT pid, usename AS user, datname AS database, state, now() - query_start AS running_for, left(query, 200) AS query FROM pg_stat_activity WHERE backend_type = 'client backend' ORDER BY query_start"] },
  { id: 'status', group: 'Inspect', label: 'Server status', description: 'Version, uptime and settings.',
    run: () => ["SELECT version(), now() - pg_postmaster_start_time() AS uptime, current_setting('max_connections') AS max_connections, current_setting('shared_buffers') AS shared_buffers"] },
  { id: 'users', group: 'Inspect', label: 'List roles', description: 'Roles that can sign in.', run: () => ["SELECT rolname AS role, rolsuper AS superuser, rolcreatedb AS create_db FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1"] },
  { id: 'create-db', group: 'Manage', label: 'Create database', description: 'A new empty database.', params: [{ name: 'name', label: 'Database name', kind: 'name', placeholder: 'shop' }],
    run: p => [`CREATE DATABASE "${name(p.name, 'Database name')}"`] },
  { id: 'create-user', group: 'Manage', label: 'Create user', description: 'A role that owns a new database.',
    params: [{ name: 'user', label: 'User name', kind: 'name', placeholder: 'shop_user' }, { name: 'password', label: 'Password', kind: 'password' }, { name: 'database', label: 'Database', kind: 'name', placeholder: 'shop' }],
    run: p => [`CREATE ROLE "${name(p.user, 'User name')}" LOGIN PASSWORD '${pw(p.password)}'`, `GRANT ALL PRIVILEGES ON DATABASE "${name(p.database, 'Database')}" TO "${p.user}"`] },
  { id: 'vacuum', group: 'Manage', label: 'Vacuum analyze', description: 'Reclaims space and refreshes planner statistics.', run: () => ['VACUUM ANALYZE'] },
  { id: 'truncate', group: 'Danger', danger: true, label: 'Truncate table', description: 'Deletes every row (and restarts its ids).', params: [{ name: 'table', label: 'Table', kind: 'table' }],
    run: p => [`TRUNCATE TABLE ${tableName(p.table).split('.').map(x => `"${x}"`).join('.')} RESTART IDENTITY CASCADE`] },
  { id: 'reset', group: 'Danger', danger: true, label: 'Reset database', description: 'Drops the public schema with everything in it, then recreates it.',
    run: () => ['DROP SCHEMA public CASCADE', 'CREATE SCHEMA public', 'GRANT ALL ON SCHEMA public TO public'] },
];

const sqlite: CommandDef[] = [
  { id: 'tables', group: 'Inspect', label: 'List tables', description: 'Tables, views, indexes and triggers.', run: () => ["SELECT type, name, tbl_name AS 'table' FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"] },
  { id: 'dbsize', group: 'Inspect', label: 'Database size', description: 'File size from page count and page size.',
    run: () => ['SELECT page_count * page_size AS bytes, ROUND(page_count * page_size / 1024.0 / 1024.0, 2) AS mb, page_count, page_size FROM pragma_page_count(), pragma_page_size()'] },
  { id: 'integrity', group: 'Inspect', label: 'Integrity check', description: 'Looks for corruption.', run: () => ['PRAGMA integrity_check'] },
  { id: 'status', group: 'Inspect', label: 'SQLite version', description: 'Library version and journal mode.', run: () => ['SELECT sqlite_version() AS version', 'PRAGMA journal_mode'] },
  { id: 'vacuum', group: 'Manage', label: 'Vacuum', description: 'Rebuilds the file to reclaim space.', run: () => ['VACUUM'] },
  { id: 'truncate', group: 'Danger', danger: true, label: 'Empty table', description: 'Deletes every row of a table.', params: [{ name: 'table', label: 'Table', kind: 'table' }],
    run: p => [`DELETE FROM "${tableName(p.table)}"`] },
  { id: 'reset', group: 'Danger', danger: true, label: 'Reset database', description: 'Drops every table, view, index and trigger.', run: () => ['__reset__'] },
];

const mongo: CommandDef[] = [
  { id: 'stats', group: 'Inspect', label: 'Database stats', description: 'Collections, objects and sizes (dbStats).', run: () => ['{"dbStats": 1, "scale": 1024}'] },
  { id: 'collections', group: 'Inspect', label: 'List collections', description: 'listCollections.', run: () => ['{"listCollections": 1, "nameOnly": true}'] },
  { id: 'status', group: 'Inspect', label: 'Server status', description: 'Version, uptime, connections, memory.', run: () => ['{"serverStatus": 1, "repl": 0, "metrics": 0, "locks": 0, "wiredTiger": 0, "tcmalloc": 0}'] },
  { id: 'currentop', group: 'Inspect', label: 'Current operations', description: 'What the server is doing now.', run: () => ['{"currentOp": 1, "active": true}'] },
  { id: 'build', group: 'Inspect', label: 'Build info', description: 'Version and build details.', run: () => ['{"buildInfo": 1}'] },
  { id: 'create-collection', group: 'Manage', label: 'Create collection', description: 'A new empty collection.', params: [{ name: 'name', label: 'Collection name', kind: 'name', placeholder: 'events' }],
    run: p => [JSON.stringify({ create: name(p.name, 'Collection name') })] },
  { id: 'drop-collection', group: 'Danger', danger: true, label: 'Drop collection', description: 'Deletes a collection and its documents.', params: [{ name: 'table', label: 'Collection', kind: 'table' }],
    run: p => [JSON.stringify({ drop: tableName(p.table) })] },
  { id: 'reset', group: 'Danger', danger: true, label: 'Drop database', description: 'Deletes this database with every collection.', run: () => ['{"dropDatabase": 1}'] },
];

const redis: CommandDef[] = [
  { id: 'info', group: 'Inspect', label: 'INFO', description: 'Server, clients, memory, keyspace.', run: () => ['INFO'] },
  { id: 'memory', group: 'Inspect', label: 'Memory', description: 'INFO memory.', run: () => ['INFO memory'] },
  { id: 'dbsize', group: 'Inspect', label: 'DBSIZE', description: 'Number of keys in this database.', run: () => ['DBSIZE'] },
  { id: 'keyspace', group: 'Inspect', label: 'Keyspace', description: 'Keys per database.', run: () => ['INFO keyspace'] },
  { id: 'clients', group: 'Inspect', label: 'CLIENT LIST', description: 'Open connections.', run: () => ['CLIENT LIST'] },
  { id: 'slowlog', group: 'Inspect', label: 'SLOWLOG', description: 'The 10 slowest recent commands.', run: () => ['SLOWLOG GET 10'] },
  { id: 'maxmemory', group: 'Inspect', label: 'Memory limit', description: 'CONFIG GET maxmemory*.', run: () => ['CONFIG GET maxmemory*'] },
  { id: 'flushdb', group: 'Danger', danger: true, label: 'FLUSHDB', description: 'Deletes every key of this database.', run: () => ['FLUSHDB'] },
  { id: 'reset', group: 'Danger', danger: true, label: 'FLUSHALL', description: 'Deletes every key of every database.', run: () => ['FLUSHALL'] },
];

export const COMMANDS: Record<EngineId, CommandDef[]> = { mariadb, postgres, sqlite, mongo, redis };

export function find(engine: EngineId, id: string) {
  const c = COMMANDS[engine].find(x => x.id === id);
  if (!c) fail('Unknown command.', 404);
  return c!;
}

/** The list for the panel, with the text each command runs (placeholders left in). */
export function describe(engine: EngineId) {
  return COMMANDS[engine].map(({ run, ...c }) => {
    let preview: string[];
    try {
      const sample = Object.fromEntries((c.params ?? []).map(p => [p.name, p.kind === 'password' ? 'secret123' : p.kind === 'table' ? 'table' : `{${p.name}}`.replace(/[{}]/g, '') || 'x']));
      preview = run(sample, { db: 'current' });
    } catch { preview = []; }
    return { ...c, preview: preview.filter(s => s !== '__reset__') };
  });
}
