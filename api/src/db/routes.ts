// HTTP routes of the Databases panel: /api/ws/:id/db/...
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DbError, fail } from './errors.js';
import { ENGINES, isEngine, isSql, NAMES, type EngineId, type ServerEngine } from './engines.js';
import * as manager from './manager.js';
import { mongoClient, redisClient, sqliteFiles } from './clients.js';
import { openSession, runScript, MAX_ROWS, dialectOf, type Session, type SqlEngine } from './sql-session.js';
import * as sql from './sql-ops.js';
import * as mongo from './mongo.js';
import * as redis from './redis.js';
import { mockRows } from './mock.js';
import { DATASETS, loadMongoSample, loadRedisSample, loadSqlSample, type Dataset } from './samples.js';
import { COMMANDS, describe as describeCommands, find as findCommand } from './commands.js';
import { record } from './store.js';
import { available as dockerAvailable } from './docker.js';
import { files } from './files.js';

type Req = FastifyRequest<{ Params: { id: string; engine?: string }; Querystring: Record<string, string | undefined>; Body: Record<string, unknown> }>;

const MAX_IMPORT = 20 * 1024 * 1024;

function wsId(req: Req) {
  if (!manager.WS_ID.test(req.params.id)) fail('Unknown workspace.', 404);
  return req.params.id;
}
function engineOf(req: Req): EngineId {
  const e = req.params.engine ?? '';
  if (!isEngine(e)) fail(`Unknown database engine "${e}".`, 404);
  return e as EngineId;
}
function sqlEngine(req: Req): SqlEngine {
  const e = engineOf(req);
  if (!isSql(e)) fail(`${NAMES[e]} is not an SQL database.`);
  return e as SqlEngine;
}
const str = (v: unknown, what: string, max = 256) => { if (typeof v !== 'string' || !v || v.length > max) fail(`${what} is missing.`); return v as string; };
const opt = (v: unknown) => (typeof v === 'string' ? v : undefined);

// SQLite files are copied in and out, so changes to one file go one at a time.
const sqliteLocks = new Map<string, Promise<unknown>>();
async function withSession<T>(engine: SqlEngine, ws: string, db: string, fn: (s: Session) => Promise<T>, opts: { timeoutMs?: number } = {}): Promise<T> {
  const go = async () => {
    const s = await openSession(engine, ws, db, opts);
    try { return await fn(s); } finally { await s.close(); }
  };
  if (engine !== 'sqlite') return go();
  const key = `${ws}/${db}`;
  const prev = sqliteLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(go);
  sqliteLocks.set(key, next);
  next.finally(() => { if (sqliteLocks.get(key) === next) sqliteLocks.delete(key); }).catch(() => {});
  return next;
}

/** The database the person picked, or the engine's default one. */
const dbOf = (engine: SqlEngine, v: unknown) => (typeof v === 'string' && v ? v : engine === 'sqlite' ? 'database.sqlite' : 'app');

function download(reply: FastifyReply, name: string, type: string, body: string) {
  return reply.header('content-type', `${type}; charset=utf-8`).header('content-disposition', `attachment; filename="${name.replace(/[^A-Za-z0-9_.-]/g, '_')}"`).send(body);
}

export async function dbRoutes(app: FastifyInstance) {
  // Messages from the databases themselves (syntax errors, constraint violations…) go to the person as they are.
  app.setErrorHandler((err: Error & { validation?: unknown; statusCode?: number; status?: number; code?: string }, _req, reply) => {
    if (err.validation) return reply.code(400).send({ message: err.message });
    if (err instanceof DbError) return reply.code(err.status).send({ message: err.message });
    if (err.statusCode === 429) return reply.code(429).send(err);
    if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' || /ECONNREFUSED|getaddrinfo|Server selection timed out/.test(err.message)) {
      return reply.code(503).send({ message: 'The database is not reachable right now. It may still be starting.' });
    }
    app.log.warn({ err: err.message }, 'database request failed');
    return reply.code(400).send({ message: err.message || 'The database refused the request.' });
  });

  const base = '/api/ws/:id/db';

  // ---- overview and lifecycle ----
  app.get(base, async (req: Req) => {
    const ws = wsId(req);
    const docker = await dockerAvailable();
    const o = await manager.overview(ws);
    return { ...o, docker, engines: o.engines, available: ENGINES.map(e => ({ engine: e, name: NAMES[e], added: !!record(ws, e) })) };
  });

  app.post(`${base}/start`, async (req: Req) => { await manager.startDbs(wsId(req)); return { ok: true }; });
  app.post(`${base}/stop`, async (req: Req) => { await manager.stopDbs(wsId(req)); return { ok: true }; });

  app.post(`${base}/env`, async (req: Req) => {
    const ws = wsId(req);
    await manager.writeEnv(ws);
    const path = opt(req.body?.path) ?? '.env';
    return { path, content: await manager.applyDotenv(ws, path) };
  });

  app.get(`${base}/:engine/usage`, async (req: Req) => {
    const e = engineOf(req);
    if (e === 'sqlite') {
      const data = await files().read(wsId(req), 'database/database.sqlite');
      return { disk: { usedMb: Math.round(((data?.length ?? 0) / 1048576) * 100) / 100, sizeMb: null } };
    }
    return manager.usage(wsId(req), e as ServerEngine);
  });

  app.post(`${base}/:engine`, async (req: Req, reply) => {
    await manager.addEngine(wsId(req), engineOf(req));
    return reply.code(202).send({ ok: true });
  });

  app.delete(`${base}/:engine`, async (req: Req) => {
    const e = engineOf(req);
    // The panel sends the engine id back as a typed confirmation.
    if (req.body?.confirm !== e) fail(`Type ${e} to confirm.`);
    await manager.removeEngine(wsId(req), e);
    return { ok: true };
  });

  for (const [action, fn] of [['start', manager.startEngine], ['stop', manager.stopEngine], ['restart', manager.restartEngine]] as const) {
    app.post(`${base}/:engine/${action}`, async (req: Req) => {
      const e = engineOf(req);
      if (e === 'sqlite') fail('SQLite has nothing to start: it is a file.');
      await fn(wsId(req), e as ServerEngine);
      return { ok: true };
    });
  }

  // ---- predefined commands ----
  app.get(`${base}/:engine/commands`, async (req: Req) => describeCommands(engineOf(req)));

  app.post(`${base}/:engine/commands/:cmd`, async (req: FastifyRequest<{ Params: { id: string; engine: string; cmd: string }; Body: { db?: string; params?: Record<string, string> } }>) => {
    const ws = wsId(req as unknown as Req);
    const e = engineOf(req as unknown as Req);
    const c = findCommand(e, req.params.cmd);
    const params = req.body?.params ?? {};
    if (isSql(e)) {
      const db = dbOf(e as SqlEngine, req.body?.db);
      const statements = c.run(params, { db });
      if (statements[0] === '__reset__') {
        return withSession(e as SqlEngine, ws, db, async s => {
          const objs = (await s.run("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','view','trigger')")).rows;
          await s.run('PRAGMA foreign_keys = OFF');
          for (const [type, name] of objs) await s.run(`DROP ${String(type).toUpperCase()} IF EXISTS "${String(name).replace(/"/g, '""')}"`);
          return { results: [], error: null, statements: [`-- dropped ${objs.length} objects`] };
        });
      }
      // The reset of MariaDB drops the database we are in: connect without one.
      const connectTo = e === 'mariadb' && c.id === 'reset' ? '' : db;
      return withSession(e as SqlEngine, ws, connectTo, async s => {
        const results = [];
        for (const st of statements) results.push(await s.run(st, [], MAX_ROWS));
        return { results, error: null, statements };
      });
    }
    if (e === 'mongo') {
      const client = await mongoClient(ws);
      const db = opt(req.body?.db) || 'app';
      const [text] = c.run(params, { db });
      return { reply: await mongo.command(client, db, text), statements: [text] };
    }
    const r = await redisClient(ws, Number(req.body?.db ?? 0));
    const out = [];
    for (const line of c.run(params, { db: '0' })) out.push(await redis.console_(r, line));
    return { reply: out.length === 1 ? out[0].reply : out.map(o => o.reply), statements: c.run(params, { db: '0' }) };
  });

  // ---- SQL engines ----
  app.get(`${base}/:engine/schema`, async (req: Req) => {
    const ws = wsId(req);
    const e = sqlEngine(req);
    const db = dbOf(e, req.query.db);
    if (e === 'sqlite' && !(await sqliteFiles(ws)).includes(db)) {
      return { databases: await sqliteFiles(ws), tables: [], missing: true };
    }
    return withSession(e, ws, db, s => sql.schema(s, ws, db));
  });

  app.get(`${base}/:engine/rows`, async (req: Req) => {
    const ws = wsId(req);
    const e = sqlEngine(req);
    const db = dbOf(e, req.query.db);
    const table = str(req.query.table, 'The table');
    let filters: sql.Filter[] = [];
    if (req.query.filters) { try { filters = JSON.parse(req.query.filters); } catch { fail('Bad filters.'); } }
    return withSession(e, ws, db, s => sql.rows(s, db, table, {
      page: Number(req.query.page ?? 0), size: Number(req.query.size ?? 50), sort: opt(req.query.sort), dir: req.query.dir === 'desc' ? 'desc' : 'asc', filters,
    }));
  });

  app.post(`${base}/:engine/rows`, async (req: Req) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.body.db);
    return { affected: await withSession(e, ws, db, s => sql.insertRow(s, db, str(req.body.table, 'The table'), (req.body.values ?? {}) as Record<string, unknown>)) };
  });
  app.patch(`${base}/:engine/rows`, async (req: Req) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.body.db);
    return { affected: await withSession(e, ws, db, s => sql.updateRow(s, db, str(req.body.table, 'The table'), req.body.key as Record<string, unknown>, (req.body.values ?? {}) as Record<string, unknown>)) };
  });
  app.delete(`${base}/:engine/rows`, async (req: Req) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.body.db);
    return { affected: await withSession(e, ws, db, s => sql.deleteRows(s, db, str(req.body.table, 'The table'), (req.body.keys ?? []) as Record<string, unknown>[])) };
  });

  app.post(`${base}/:engine/query`, async (req: Req) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.body.db);
    const text = str(req.body.sql, 'The query', 1024 * 1024);
    const limit = Math.min(Math.max(1, Number(req.body.limit ?? 500)), MAX_ROWS);
    if (req.body.explain) {
      const prefix = e === 'sqlite' ? 'EXPLAIN QUERY PLAN ' : e === 'postgres' ? 'EXPLAIN (FORMAT TEXT, VERBOSE) ' : 'EXPLAIN ';
      return withSession(e, ws, db, async s => ({ results: [await s.run(prefix + text.trim().replace(/;\s*$/, ''), [], limit)], error: null }));
    }
    return withSession(e, ws, db, s => runScript(s, text, limit));
  });

  app.post(`${base}/:engine/tables`, async (req: Req) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.body.db);
    const statement = sql.createTableSql(dialectOf(e), str(req.body.name, 'The table name', 128), (req.body.columns ?? []) as sql.ColumnDef[]);
    if (req.body.preview) return { statements: [statement] };
    await withSession(e, ws, db, s => s.run(statement));
    return { statements: [statement] };
  });

  app.patch(`${base}/:engine/tables`, async (req: Req) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.body.db);
    const statements = sql.alterSql(dialectOf(e), str(req.body.table, 'The table'), (req.body.ops ?? []) as sql.AlterOp[]);
    if (!statements.length) fail('Nothing to change.');
    if (req.body.preview) return { statements };
    await withSession(e, ws, db, async s => { for (const st of statements) await s.run(st); });
    return { statements };
  });

  app.delete(`${base}/:engine/tables`, async (req: Req) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.body.db);
    const table = str(req.body.table, 'The table');
    if (req.body.confirm !== table) fail(`Type ${table} to confirm.`);
    const kind = req.body.view ? 'VIEW' : 'TABLE';
    const statement = `DROP ${kind} ${sql.tableRef(dialectOf(e), table)}${e === 'postgres' ? ' CASCADE' : ''}`;
    await withSession(e, ws, db, async s => { if (e === 'mariadb') await s.run('SET FOREIGN_KEY_CHECKS = 0'); await s.run(statement); });
    return { statements: [statement] };
  });

  app.get(`${base}/:engine/export`, async (req: Req, reply) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.query.db);
    const format = req.query.format ?? 'sql';
    const table = opt(req.query.table);
    if (format === 'sql') {
      const text = await withSession(e, ws, db, s => sql.dump(s, db, table ? [table] : undefined), { timeoutMs: 120_000 });
      return download(reply, `${table ?? db.replace(/\.(sqlite3?|db)$/, '')}.sql`, 'application/sql', text);
    }
    if (!table) fail('Pick a table to export as CSV or JSON.');
    const data = await withSession(e, ws, db, s => sql.allRows(s, table!), { timeoutMs: 120_000 });
    const named = data.columns.filter(c => !c.startsWith('__rv_'));
    const rows = data.rows;
    return format === 'csv'
      ? download(reply, `${table}.csv`, 'text/csv', sql.toCsv(named, rows))
      : download(reply, `${table}.json`, 'application/json', sql.toJson(named, rows));
  });

  app.post(`${base}/:engine/import`, { bodyLimit: MAX_IMPORT * 2 }, async (req: Req) => {
    const ws = wsId(req); const e = sqlEngine(req); const db = dbOf(e, req.body.db);
    const text = str(req.body.text, 'The file', MAX_IMPORT);
    if (req.body.format === 'csv') {
      return withSession(e, ws, db, s => sql.importCsv(s, db, str(req.body.table, 'The table'), text, !!req.body.skipAuto), { timeoutMs: 120_000 });
    }
    await withSession(e, ws, db, s => s.script(text), { timeoutMs: 120_000 });
    return { ok: true };
  });

  app.post(`${base}/:engine/mock`, async (req: Req) => {
    const ws = wsId(req); const e = engineOf(req);
    const count = Number(req.body.count ?? 100);
    if (e === 'mongo') return mongo.mock(await mongoClient(ws), opt(req.body.db) || 'app', str(req.body.collection ?? req.body.table, 'The collection'), count);
    if (!isSql(e)) fail(`Mock data is for tables and collections. Use Load sample data for ${NAMES[e]}.`);
    const db = dbOf(e as SqlEngine, req.body.db);
    return withSession(e as SqlEngine, ws, db, s => mockRows(s, db, str(req.body.table, 'The table'), count), { timeoutMs: 120_000 });
  });

  app.post(`${base}/:engine/sample`, async (req: Req) => {
    const ws = wsId(req); const e = engineOf(req);
    const pick = ((req.body.datasets as string[] | undefined) ?? [...DATASETS]).filter((d): d is Dataset => (DATASETS as readonly string[]).includes(d));
    if (!pick.length && e !== 'redis') fail('Pick at least one dataset.');
    if (e === 'redis') return loadRedisSample(await redisClient(ws, Number(req.body.db ?? 0)));
    if (e === 'mongo') return loadMongoSample((await mongoClient(ws)).db(opt(req.body.db) || 'app'), pick);
    const db = dbOf(e as SqlEngine, req.body.db);
    return withSession(e as SqlEngine, ws, db, s => loadSqlSample(s, db, pick), { timeoutMs: 120_000 });
  });

  // ---- MongoDB ----
  const m = `${base}/mongo`;
  app.get(`${m}/schema`, async (req: Req) => mongo.schema(await mongoClient(wsId(req))));
  app.post(`${m}/find`, async (req: Req) => mongo.find(await mongoClient(wsId(req)), {
    db: opt(req.body.db) || 'app', collection: str(req.body.collection, 'The collection'), filter: opt(req.body.filter), sort: opt(req.body.sort),
    projection: opt(req.body.projection), limit: Number(req.body.limit ?? 50), skip: Number(req.body.skip ?? 0),
  }));
  app.post(`${m}/docs`, async (req: Req) => mongo.insert(await mongoClient(wsId(req)), opt(req.body.db) || 'app', str(req.body.collection, 'The collection'), str(req.body.document, 'The document', MAX_IMPORT)));
  app.put(`${m}/docs`, async (req: Req) => mongo.replace(await mongoClient(wsId(req)), opt(req.body.db) || 'app', str(req.body.collection, 'The collection'), req.body.id, str(req.body.document, 'The document', MAX_IMPORT)));
  app.delete(`${m}/docs`, async (req: Req) => mongo.remove(await mongoClient(wsId(req)), opt(req.body.db) || 'app', str(req.body.collection, 'The collection'), (req.body.ids ?? []) as unknown[]));
  app.post(`${m}/collections`, async (req: Req) => { await mongo.createCollection(await mongoClient(wsId(req)), opt(req.body.db) || 'app', str(req.body.collection, 'The collection')); return { ok: true }; });
  app.delete(`${m}/collections`, async (req: Req) => {
    const coll = str(req.body.collection, 'The collection');
    if (req.body.confirm !== coll) fail(`Type ${coll} to confirm.`);
    await mongo.dropCollection(await mongoClient(wsId(req)), opt(req.body.db) || 'app', coll);
    return { ok: true };
  });
  app.post(`${m}/indexes`, async (req: Req) => mongo.createIndex(await mongoClient(wsId(req)), opt(req.body.db) || 'app', str(req.body.collection, 'The collection'), str(req.body.keys, 'The keys', 4096), !!req.body.unique, opt(req.body.name)));
  app.delete(`${m}/indexes`, async (req: Req) => { await mongo.dropIndex(await mongoClient(wsId(req)), opt(req.body.db) || 'app', str(req.body.collection, 'The collection'), str(req.body.name, 'The index')); return { ok: true }; });
  app.post(`${m}/command`, async (req: Req) => ({ reply: await mongo.command(await mongoClient(wsId(req)), opt(req.body.db) || 'app', str(req.body.command, 'The command', 64 * 1024)) }));
  app.get(`${m}/export`, async (req: Req, reply) => {
    const coll = str(req.query.collection, 'The collection');
    return download(reply, `${coll}.json`, 'application/json', await mongo.exportCollection(await mongoClient(wsId(req)), req.query.db || 'app', coll));
  });
  app.post(`${m}/import`, { bodyLimit: MAX_IMPORT * 2 }, async (req: Req) =>
    mongo.importCollection(await mongoClient(wsId(req)), opt(req.body.db) || 'app', str(req.body.collection, 'The collection'), str(req.body.text, 'The file', MAX_IMPORT)));

  // ---- Redis ----
  const r = `${base}/redis`;
  const rdb = (v: unknown) => Number(v ?? 0) || 0;
  app.get(`${r}/keys`, async (req: Req) => redis.scan(await redisClient(wsId(req), rdb(req.query.db)), { pattern: req.query.pattern, cursor: req.query.cursor, type: req.query.type || undefined }));
  app.get(`${r}/key`, async (req: Req) => redis.get(await redisClient(wsId(req), rdb(req.query.db)), str(req.query.key, 'The key', 4096)));
  app.put(`${r}/key`, async (req: Req) => {
    await redis.set(await redisClient(wsId(req), rdb(req.body.db)), {
      key: str(req.body.key, 'The key', 4096), type: str(req.body.type, 'The type'), value: req.body.value,
      ttlSeconds: req.body.ttlSeconds === undefined ? undefined : (req.body.ttlSeconds as number | null), create: !!req.body.create,
    });
    return { ok: true };
  });
  app.post(`${r}/ttl`, async (req: Req) => { await redis.ttl(await redisClient(wsId(req), rdb(req.body.db)), str(req.body.key, 'The key', 4096), req.body.seconds === null ? null : Number(req.body.seconds)); return { ok: true }; });
  app.post(`${r}/rename`, async (req: Req) => { await redis.rename(await redisClient(wsId(req), rdb(req.body.db)), str(req.body.key, 'The key', 4096), str(req.body.to, 'The new name', 4096)); return { ok: true }; });
  app.delete(`${r}/key`, async (req: Req) => ({ deleted: await redis.del(await redisClient(wsId(req), rdb(req.body.db)), (req.body.keys ?? []) as string[]) }));
  app.post(`${r}/command`, async (req: Req) => redis.console_(await redisClient(wsId(req), rdb(req.body.db)), str(req.body.command, 'The command', 64 * 1024)));
  app.get(`${r}/info`, async (req: Req) => redis.info(await redisClient(wsId(req), rdb(req.query.db)), req.query.section));

  void COMMANDS;
}
