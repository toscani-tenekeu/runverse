//! Connections to a workspace's databases, kept open between requests (port of `api/src/db/clients.ts`):
//! mysql_async, tokio-postgres, rusqlite, mongodb, redis.
#![allow(unused_variables)]

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use super::engines::EngineId;
use crate::state::AppState;

/// `RV_DB_QUERY_TIMEOUT_MS` (15 s).
pub static QUERY_TIMEOUT: LazyLock<Duration> =
    LazyLock::new(|| Duration::from_millis(crate::config::env_number("RV_DB_QUERY_TIMEOUT_MS", 15_000.0).max(0.0) as u64));

/// Open clients by workspace (fields are the group's to define).
#[derive(Default)]
pub struct Clients {
    pub mongo: Mutex<HashMap<String, mongodb::Client>>,
    pub redis: Mutex<HashMap<(String, i64), redis::aio::MultiplexedConnection>>,
}

pub async fn mysql_connection(app: &AppState, ws: &str, database: Option<&str>, multi: bool, timeout: Option<Duration>) -> anyhow::Result<mysql_async::Conn> {
    todo!("port of db/clients.ts:mysqlConnection")
}

pub async fn pg_client(app: &AppState, ws: &str, database: &str, timeout: Option<Duration>) -> anyhow::Result<tokio_postgres::Client> {
    todo!("port of db/clients.ts:pgClient")
}

/// SQLite files of the workspace (in `database/`).
pub async fn sqlite_files(app: &AppState, ws: &str) -> anyhow::Result<Vec<String>> {
    todo!("port of db/clients.ts:sqliteFiles")
}

/// Opens a SQLite file of the workspace (`database.sqlite` by default).
pub async fn sqlite_open(app: &AppState, ws: &str, name: &str) -> anyhow::Result<rusqlite::Connection> {
    todo!("port of db/clients.ts:sqliteOpen")
}

pub async fn mongo_client(app: &AppState, ws: &str) -> anyhow::Result<mongodb::Client> {
    todo!("port of db/clients.ts:mongoClient")
}

pub async fn redis_client(app: &AppState, ws: &str, db: i64) -> anyhow::Result<redis::aio::MultiplexedConnection> {
    todo!("port of db/clients.ts:redisClient")
}

/// Closes the clients of a workspace (one engine, or all).
pub async fn close_clients(app: &AppState, ws: &str, engine: Option<EngineId>) {
    todo!("port of db/clients.ts:closeClients")
}

pub async fn ping(app: &AppState, ws: &str, engine: EngineId) -> bool {
    todo!("port of db/clients.ts:ping")
}

/// `withTimeout`: Err "<what> took too long…" after `timeout`.
pub async fn with_timeout<T>(fut: impl std::future::Future<Output = anyhow::Result<T>>, timeout: Duration, what: &str) -> anyhow::Result<T> {
    todo!("port of db/clients.ts:withTimeout")
}
