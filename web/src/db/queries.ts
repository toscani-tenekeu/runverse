// Cached reads of the Databases panel for @solidjs/router: `createAsync(() => settle(schemaQuery(ws, engine, db)))`.
// After a change, `revalidate(schemaQuery.key)` (every argument) or `revalidate(schemaQuery.keyFor(…))` (one).
import { query } from '@solidjs/router';
import { dbApi, type EngineId, type Filter, type SqlEngine } from './api';

export const overviewQuery = query((ws: string) => dbApi(ws).overview(), 'db-overview');
/** `status` is part of the key so a restarted engine reads fresh numbers. */
export const usageQuery = query((ws: string, engine: EngineId, _status: string) => dbApi(ws).usage(engine), 'db-usage');
export const commandsQuery = query((ws: string, engine: EngineId) => dbApi(ws).commands(engine), 'db-commands');

export const schemaQuery = query((ws: string, engine: SqlEngine, db: string) => dbApi(ws).schema(engine, db), 'db-schema');
export interface RowsArgs { page: number; size: number; sort?: string; dir?: string; filters: Filter[] }
export const rowsQuery = query(
  (ws: string, engine: SqlEngine, db: string, table: string, o: RowsArgs) => dbApi(ws).rows(engine, db, table, o),
  'db-rows',
);

export const mongoSchemaQuery = query((ws: string) => dbApi(ws).mongoSchema(), 'db-mongo');
export interface FindArgs { db: string; collection: string; filter: string; sort: string; limit: number; skip: number }
export const mongoFindQuery = query((ws: string, o: FindArgs) => dbApi(ws).mongoFind(o), 'db-mongo-find');

export const redisKeysQuery = query((ws: string, db: number, pattern: string, type: string) => dbApi(ws).redisKeys(db, pattern, type), 'db-redis-keys');
export const redisKeyQuery = query((ws: string, db: number, key: string) => dbApi(ws).redisGet(db, key), 'db-redis-key');

/** A read that never throws, so a failed request shows inline instead of reaching the page's ErrorBoundary. */
export type Settled<T> = { value: T; error?: undefined } | { value?: undefined; error: Error };
export const settle = <T,>(p: Promise<T>): Promise<Settled<T>> =>
  p.then(value => ({ value }), (error: unknown) => ({ error: error instanceof Error ? error : new Error(String(error)) }));
