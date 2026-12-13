//! Life of the database sidecars (port of `api/src/db/manager.ts`): add, remove, start, stop, status, and
//! the connection files (.runverse/env.sh, .env).
#![allow(unused_variables)]

use serde::Serialize;
use serde_json::Value;

use super::engines::EngineId;
use crate::state::AppState;

/// 'running' | 'starting' | 'downloading' | 'stopping' | 'removing' | 'stopped' | 'error'.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Running,
    Starting,
    Downloading,
    Stopping,
    Removing,
    Stopped,
    Error,
}

/// `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$`.
pub fn is_ws_id(ws: &str) -> bool {
    let b = ws.as_bytes();
    !b.is_empty() && b.len() <= 48 && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
}

/// The workspace network exists and the API is on it.
pub async fn ensure_network(app: &AppState, ws: &str) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:ensureNetwork")
}
pub async fn reachable(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:reachable")
}
pub async fn add_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:addEngine")
}
pub async fn remove_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:removeEngine")
}
/// The workspace opened: its server databases start with it (`LIMIT_DB_RUNNING_PER_WORKSPACE` at most).
pub async fn start_dbs(app: &AppState, ws: &str) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:startDbs")
}
/// The workspace stopped: its sidecars stop too.
pub async fn stop_dbs(app: &AppState, ws: &str) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:stopDbs")
}
pub async fn restart_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:restartEngine")
}
pub async fn start_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:startEngine")
}
pub async fn stop_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:stopEngine")
}
/// Forgets the in-memory state of a workspace.
pub fn forget(app: &AppState, ws: &str) {
    todo!("port of db/manager.ts:forget")
}
/// The body of GET /api/ws/:id/db (without `docker` and `available`).
pub async fn overview(app: &AppState, ws: &str) -> anyhow::Result<Value> {
    todo!("port of db/manager.ts:overview")
}
pub async fn usage(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<Value> {
    todo!("port of db/manager.ts:usage")
}
pub async fn write_env(app: &AppState, ws: &str) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:writeEnv")
}
pub async fn apply_dotenv(app: &AppState, ws: &str, path: &str) -> anyhow::Result<Value> {
    todo!("port of db/manager.ts:applyDotenv")
}
/// At startup: running sidecars rejoin their workspace networks. Errors are logged by the caller.
pub async fn reconnect_running(app: &AppState) -> anyhow::Result<()> {
    todo!("port of db/manager.ts:reconnectRunning")
}
