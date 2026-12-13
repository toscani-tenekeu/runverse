//! The Databases panel's routes under /api/ws/{id}/db (port of `api/src/db/routes.ts`). The workspace
//! guard (`workspace::guard_database_routes`) has already checked the workspace and its owner token.
//!
//! Errors go through the scope's own handler: return [`DbResult`] (or call `errors::into_response`).
//! Bodies: Fastify's default parsers only (this scope was registered before the octet-stream parser), read
//! with `crate::body::parse_body` and the route's limit (imports: `MAX_IMPORT * 2`).
#![allow(unused_variables)]

use axum::Router;
use axum::extract::{Request, State};
use axum::routing::{get, post};

use super::errors::DbResult;
use crate::state::AppState;

/// Biggest import (CSV, SQL, JSON), bytes.
pub const MAX_IMPORT: usize = 20 * 1024 * 1024;

macro_rules! todo_route {
    ($($name:ident => $what:literal),* $(,)?) => {$(
        async fn $name(State(app): State<AppState>, req: Request) -> DbResult {
            todo!(concat!("port of db/routes.ts: ", $what))
        }
    )*};
}

todo_route! {
    overview => "GET /api/ws/:id/db",
    start_all => "POST /api/ws/:id/db/start",
    stop_all => "POST /api/ws/:id/db/stop",
    env => "POST /api/ws/:id/db/env",
    usage => "GET /api/ws/:id/db/:engine/usage",
    add => "POST /api/ws/:id/db/:engine",
    remove => "DELETE /api/ws/:id/db/:engine",
    start_engine => "POST /api/ws/:id/db/:engine/start",
    stop_engine => "POST /api/ws/:id/db/:engine/stop",
    restart_engine => "POST /api/ws/:id/db/:engine/restart",
    commands => "GET /api/ws/:id/db/:engine/commands",
    run_command => "POST /api/ws/:id/db/:engine/commands/:cmd",
    schema => "GET /api/ws/:id/db/:engine/schema",
    rows => "GET /api/ws/:id/db/:engine/rows",
    insert_row => "POST /api/ws/:id/db/:engine/rows",
    update_row => "PATCH /api/ws/:id/db/:engine/rows",
    delete_rows => "DELETE /api/ws/:id/db/:engine/rows",
    query => "POST /api/ws/:id/db/:engine/query",
    create_table => "POST /api/ws/:id/db/:engine/tables",
    alter_table => "PATCH /api/ws/:id/db/:engine/tables",
    drop_table => "DELETE /api/ws/:id/db/:engine/tables",
    export => "GET /api/ws/:id/db/:engine/export",
    import => "POST /api/ws/:id/db/:engine/import",
    mock => "POST /api/ws/:id/db/:engine/mock",
    sample => "POST /api/ws/:id/db/:engine/sample",
    mongo_schema => "GET /api/ws/:id/db/mongo/schema",
    mongo_find => "POST /api/ws/:id/db/mongo/find",
    mongo_insert => "POST /api/ws/:id/db/mongo/docs",
    mongo_replace => "PUT /api/ws/:id/db/mongo/docs",
    mongo_remove => "DELETE /api/ws/:id/db/mongo/docs",
    mongo_create_collection => "POST /api/ws/:id/db/mongo/collections",
    mongo_drop_collection => "DELETE /api/ws/:id/db/mongo/collections",
    mongo_create_index => "POST /api/ws/:id/db/mongo/indexes",
    mongo_drop_index => "DELETE /api/ws/:id/db/mongo/indexes",
    mongo_command => "POST /api/ws/:id/db/mongo/command",
    mongo_export => "GET /api/ws/:id/db/mongo/export",
    mongo_import => "POST /api/ws/:id/db/mongo/import",
    redis_keys => "GET /api/ws/:id/db/redis/keys",
    redis_get => "GET /api/ws/:id/db/redis/key",
    redis_set => "PUT /api/ws/:id/db/redis/key",
    redis_del => "DELETE /api/ws/:id/db/redis/key",
    redis_ttl => "POST /api/ws/:id/db/redis/ttl",
    redis_rename => "POST /api/ws/:id/db/redis/rename",
    redis_command => "POST /api/ws/:id/db/redis/command",
    redis_info => "GET /api/ws/:id/db/redis/info",
}

pub fn router(_app: &AppState) -> Router<AppState> {
    const B: &str = "/api/ws/{id}/db";
    let p = |s: &str| format!("{B}{s}");
    Router::new()
        .route(B, get(overview))
        .route(&p("/start"), post(start_all))
        .route(&p("/stop"), post(stop_all))
        .route(&p("/env"), post(env))
        .route(&p("/{engine}"), post(add).delete(remove))
        .route(&p("/{engine}/usage"), get(usage))
        .route(&p("/{engine}/start"), post(start_engine))
        .route(&p("/{engine}/stop"), post(stop_engine))
        .route(&p("/{engine}/restart"), post(restart_engine))
        .route(&p("/{engine}/commands"), get(commands))
        .route(&p("/{engine}/commands/{cmd}"), post(run_command))
        .route(&p("/{engine}/schema"), get(schema))
        .route(&p("/{engine}/rows"), get(rows).post(insert_row).patch(update_row).delete(delete_rows))
        .route(&p("/{engine}/query"), post(query))
        .route(&p("/{engine}/tables"), post(create_table).patch(alter_table).delete(drop_table))
        .route(&p("/{engine}/export"), get(export))
        .route(&p("/{engine}/import"), post(import))
        .route(&p("/{engine}/mock"), post(mock))
        .route(&p("/{engine}/sample"), post(sample))
        .route(&p("/mongo/schema"), get(mongo_schema))
        .route(&p("/mongo/find"), post(mongo_find))
        .route(&p("/mongo/docs"), post(mongo_insert).put(mongo_replace).delete(mongo_remove))
        .route(&p("/mongo/collections"), post(mongo_create_collection).delete(mongo_drop_collection))
        .route(&p("/mongo/indexes"), post(mongo_create_index).delete(mongo_drop_index))
        .route(&p("/mongo/command"), post(mongo_command))
        .route(&p("/mongo/export"), get(mongo_export))
        .route(&p("/mongo/import"), post(mongo_import))
        .route(&p("/redis/keys"), get(redis_keys))
        .route(&p("/redis/key"), get(redis_get).put(redis_set).delete(redis_del))
        .route(&p("/redis/ttl"), post(redis_ttl))
        .route(&p("/redis/rename"), post(redis_rename))
        .route(&p("/redis/command"), post(redis_command))
        .route(&p("/redis/info"), get(redis_info))
}
