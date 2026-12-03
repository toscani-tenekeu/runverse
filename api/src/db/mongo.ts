// MongoDB: collections, documents (Extended JSON in and out), indexes, export/import, commands.
import { BSON, type ObjectId, type Document, type MongoClient } from 'mongodb';

const { EJSON } = BSON;
import { fail } from './errors.js';
import { mockDocument, MAX_MOCK } from './mock.js';
import { QUERY_TIMEOUT_MS } from './clients.js';

const SYSTEM = new Set(['admin', 'config', 'local']);
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}$/;
export const MAX_DOCS = 1000;

const out = (v: unknown) => EJSON.serialize(v, { relaxed: true });

/** Parses Extended JSON typed by the person ({"_id": {"$oid": "…"}}, {"createdAt": {"$date": "…"}}). */
export function parseDoc(text: string | undefined, what = 'filter'): Document {
  if (!text || !text.trim()) return {};
  try {
    const v = EJSON.parse(text, { relaxed: true });
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`The ${what} must be a JSON object.`);
    return v as Document;
  } catch (e) {
    if ((e as { status?: number }).status) throw e;
    return fail(`The ${what} is not valid JSON: ${(e as Error).message}`);
  }
}

function name(v: string, what: string) {
  if (!NAME.test(v) || v.startsWith('system.')) fail(`"${v}" is not a valid ${what} name.`);
  return v;
}

/** _id as sent back by the panel: {"$oid": "…"} or a plain value. */
function idFrom(v: unknown): unknown {
  return v && typeof v === 'object' ? EJSON.deserialize(v as Document, { relaxed: true }) : v;
}

export async function schema(client: MongoClient) {
  const { databases } = await client.db('admin').admin().listDatabases();
  const dbs = databases.map(d => d.name).filter(n => !SYSTEM.has(n));
  if (!dbs.includes('app')) dbs.unshift('app');
  const result = [];
  for (const d of dbs) {
    const db = client.db(d);
    const cols = await db.listCollections({}, { nameOnly: false }).toArray();
    const collections = await Promise.all(cols.filter(c => !c.name.startsWith('system.')).sort((a, b) => a.name.localeCompare(b.name)).map(async c => {
      const coll = db.collection(c.name);
      const [count, indexes, stats] = await Promise.all([
        coll.estimatedDocumentCount().catch(() => null),
        c.type === 'view' ? [] : coll.indexes().catch(() => []),
        db.command({ collStats: c.name }).catch(() => null),
      ]);
      return {
        name: c.name, type: c.type ?? 'collection', count, sizeBytes: stats?.storageSize ?? null,
        indexes: indexes.map(i => ({ name: i.name, keys: i.key, unique: !!i.unique })),
      };
    }));
    result.push({ name: d, collections });
  }
  return { databases: result };
}

export async function find(client: MongoClient, o: { db: string; collection: string; filter?: string; sort?: string; projection?: string; limit?: number; skip?: number }) {
  const coll = client.db(name(o.db, 'database')).collection(name(o.collection, 'collection'));
  const filter = parseDoc(o.filter);
  const limit = Math.min(Math.max(1, o.limit ?? 50), MAX_DOCS);
  const cursor = coll.find(filter, { maxTimeMS: QUERY_TIMEOUT_MS })
    .sort(parseDoc(o.sort, 'sort') as never).project(parseDoc(o.projection, 'projection')).skip(Math.max(0, o.skip ?? 0)).limit(limit);
  const [docs, total] = await Promise.all([cursor.toArray(), coll.countDocuments(filter, { maxTimeMS: QUERY_TIMEOUT_MS })]);
  return { documents: docs.map(out), total, limit, skip: o.skip ?? 0 };
}

export async function insert(client: MongoClient, db: string, collection: string, text: string) {
  const parsed = EJSON.parse(text, { relaxed: true });
  const docs = (Array.isArray(parsed) ? parsed : [parsed]) as Document[];
  if (!docs.length || docs.some(d => !d || typeof d !== 'object' || Array.isArray(d))) fail('Write a JSON object (or an array of objects).');
  const res = await client.db(name(db, 'database')).collection(name(collection, 'collection')).insertMany(docs);
  return { inserted: res.insertedCount, ids: Object.values(res.insertedIds).map(out) };
}

export async function replace(client: MongoClient, db: string, collection: string, id: unknown, text: string) {
  const doc = parseDoc(text, 'document');
  delete doc._id;
  const res = await client.db(name(db, 'database')).collection(name(collection, 'collection')).replaceOne({ _id: idFrom(id) as ObjectId }, doc);
  if (!res.matchedCount) fail('That document is gone. Reload and try again.', 409);
  return { modified: res.modifiedCount };
}

export async function remove(client: MongoClient, db: string, collection: string, ids: unknown[]) {
  if (!ids.length) fail('Pick documents to delete.');
  const res = await client.db(name(db, 'database')).collection(name(collection, 'collection')).deleteMany({ _id: { $in: ids.map(idFrom) as ObjectId[] } });
  return { deleted: res.deletedCount };
}

export async function createCollection(client: MongoClient, db: string, collection: string) {
  await client.db(name(db, 'database')).createCollection(name(collection, 'collection'));
}
export async function dropCollection(client: MongoClient, db: string, collection: string) {
  await client.db(name(db, 'database')).collection(name(collection, 'collection')).drop();
}

export async function createIndex(client: MongoClient, db: string, collection: string, keysText: string, unique: boolean, indexName?: string) {
  const keys = parseDoc(keysText, 'index keys');
  if (!Object.keys(keys).length) fail('Give the index keys, e.g. {"email": 1}.');
  return { name: await client.db(name(db, 'database')).collection(name(collection, 'collection')).createIndex(keys as never, { unique, ...(indexName ? { name: indexName } : {}) }) };
}
export async function dropIndex(client: MongoClient, db: string, collection: string, indexName: string) {
  if (indexName === '_id_') fail('The _id index cannot be dropped.');
  await client.db(name(db, 'database')).collection(name(collection, 'collection')).dropIndex(indexName);
}

export async function exportCollection(client: MongoClient, db: string, collection: string) {
  const docs = await client.db(name(db, 'database')).collection(name(collection, 'collection')).find({}, { maxTimeMS: 60_000 }).limit(200_000).toArray();
  return EJSON.stringify(docs, undefined, 2, { relaxed: false });
}

/** A JSON array, or one document per line (mongoexport's format). */
export async function importCollection(client: MongoClient, db: string, collection: string, text: string) {
  const t = text.trim();
  let docs: Document[];
  try {
    docs = t.startsWith('[') ? EJSON.parse(t, { relaxed: false }) as Document[] : t.split('\n').filter(l => l.trim()).map(l => EJSON.parse(l, { relaxed: false }) as Document);
  } catch (e) { return fail(`The file is not valid JSON: ${(e as Error).message}`); }
  if (!docs.length) fail('The file has no documents.');
  const coll = client.db(name(db, 'database')).collection(name(collection, 'collection'));
  let inserted = 0;
  for (let i = 0; i < docs.length; i += 1000) inserted += (await coll.insertMany(docs.slice(i, i + 1000), { ordered: false })).insertedCount;
  return { inserted };
}

export async function mock(client: MongoClient, db: string, collection: string, count: number) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_MOCK) fail(`Pick between 1 and ${MAX_MOCK} documents.`);
  const coll = client.db(name(db, 'database')).collection(name(collection, 'collection'));
  const sample = await coll.findOne({}, { sort: { _id: -1 } });
  const docs = Array.from({ length: count }, (_, i) => mockDocument(sample, i));
  for (let i = 0; i < docs.length; i += 1000) await coll.insertMany(docs.slice(i, i + 1000));
  return { inserted: count, shapedLike: sample ? 'the latest document' : 'a person' };
}

// Commands that would hand the server over or shut it down are refused; the rest is the person's own database.
const REFUSED = new Set(['shutdown', 'createuser', 'updateuser', 'dropuser', 'dropallusersfromdatabase', 'grantrolestouser', 'revokerolesfromuser', 'setparameter', 'fsync', 'replsetinitiate', 'replsetreconfig', 'logrotate', 'setfeaturecompatibilityversion']);

export async function command(client: MongoClient, db: string, text: string) {
  const cmd = parseDoc(text, 'command');
  const first = Object.keys(cmd)[0];
  if (!first) fail('Write a command, e.g. {"dbStats": 1}.');
  if (REFUSED.has(first.toLowerCase())) fail(`${first} is not allowed from the panel.`, 403);
  if (!('maxTimeMS' in cmd) && !['ping', 'buildinfo', 'hello', 'ismaster'].includes(first.toLowerCase())) (cmd as Document).maxTimeMS = QUERY_TIMEOUT_MS;
  return out(await client.db(name(db, 'database')).command(cmd));
}

export async function dropDatabase(client: MongoClient, db: string) {
  await client.db(name(db, 'database')).dropDatabase();
}
