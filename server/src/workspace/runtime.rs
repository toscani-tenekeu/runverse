//! The workspace runtime (port of `api/src/workspace/runtime.ts`): containers, networks, quotas, the idle
//! reaper and the startup sweep.
//!
//! The TS wired the other groups in with hooks (`hooks.idleLimitMs`, `hooks.canStart`, `hooks.afterStart`,
//! `onStop`, `onStart`). Here they are direct calls, made by this module:
//! - idle limit: `crate::limits::idle_limit_ms(app, Some(id))`;
//! - before a start: `app.hosted().start_gate(id)?`, then `crate::limits::slots::can_start(app, id).await?`;
//! - after a start: `crate::limits::abuse::after_start(app, id).await` (errors logged);
//! - just started (not already running): `super::devserver::on_start(app, id, template)`;
//! - stopped or destroyed: `super::terminal::drop_sessions(app, id)` and `crate::limits::slots::released(app, id)`;
//! - databases: `crate::db::{start_dbs, stop_dbs, delete_dbs, sweep_dbs}`, files via `app.db.set_workspace_files`.
#![allow(unused_variables)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rusqlite::OptionalExtension;
use serde::Serialize;

use super::config::{SERVICES, WS, subnet};
use super::docker::DockerError;
use crate::config::now_ms;
use crate::hosted::{FuelEmpty, ProjectSpec};
use crate::state::AppState;

/// A row of the `workspaces` table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkspaceRow {
    pub id: String,
    pub template: String,
    /// The workspace's /28 (see `config::subnet`).
    pub net: u32,
}

/// Why a runtime operation failed. Routes answer: `Busy` 503 `{ message, busy: true }`, `FuelEmpty` 402,
/// anything else 502 (the root error handler). Clone, so concurrent starts can share one outcome.
#[derive(Debug, Clone, thiserror::Error)]
pub enum RuntimeError {
    /// All slots are in use (`BusyError`).
    #[error("{0}")]
    Busy(String),
    #[error(transparent)]
    FuelEmpty(#[from] FuelEmpty),
    #[error(transparent)]
    Docker(#[from] DockerError),
    #[error("{0:#}")]
    Other(Arc<anyhow::Error>),
}

impl From<anyhow::Error> for RuntimeError {
    fn from(e: anyhow::Error) -> Self {
        RuntimeError::Other(Arc::new(e))
    }
}

impl RuntimeError {
    pub fn other(message: impl std::fmt::Display) -> Self {
        RuntimeError::Other(Arc::new(anyhow::anyhow!("{message}")))
    }
}

/// In-memory bookkeeping of the runtime (fields beyond these are the group's to add).
#[derive(Default)]
pub struct RuntimeState {
    /// Last activity of each workspace (ms): a workspace nobody used for the idle limit is stopped.
    pub last_active: Mutex<HashMap<String, i64>>,
}

/// `$WS_ROOT/ws/<id>`.
pub fn dir(id: &str) -> PathBuf {
    PathBuf::from(&WS.root).join("ws").join(id)
}

/// `$WS_ROOT/ws/<id>/project` (/workspace in the container).
pub fn project_dir(id: &str) -> PathBuf {
    dir(id).join("project")
}

pub fn get_workspace(app: &AppState, id: &str) -> Option<WorkspaceRow> {
    app.store
        .with_conn(|c| {
            c.query_row("SELECT id, template, net FROM workspaces WHERE id = ?", [id], |r| {
                Ok(WorkspaceRow { id: r.get(0)?, template: r.get(1)?, net: r.get(2)? })
            })
            .optional()
        })
        .ok()
        .flatten()
}

pub fn touch(app: &AppState, id: &str) {
    app.workspace.runtime.last_active.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), now_ms());
}

pub fn last_activity(app: &AppState, id: &str) -> Option<i64> {
    app.workspace.runtime.last_active.lock().unwrap_or_else(|e| e.into_inner()).get(id).copied()
}

/// Size of a project: its plan's (hosted plans) or the install's defaults.
pub fn spec_of(app: &AppState, id: &str) -> ProjectSpec {
    app.hosted().project_spec(id).unwrap_or(ProjectSpec { cpus: WS.cpus, memory_mb: WS.memory_mb, disk_mb: WS.disk_mb })
}

/// Makes the files of a new workspace from a template, or as a copy of workspace `from` (native Rust:
/// tar + flate2 for templates, a recursive copy for forks; no `tar`/`cp` processes).
pub async fn create_files(app: &AppState, id: &str, template: &str, from: Option<&str>) -> Result<(), RuntimeError> {
    todo!("port of workspace/runtime.ts:createFiles")
}

pub async fn is_running(app: &AppState, id: &str) -> Result<bool, RuntimeError> {
    todo!("port of workspace/runtime.ts:isRunning")
}

/// Ids of this install's running workspaces.
pub async fn running(app: &AppState) -> Result<Vec<String>, RuntimeError> {
    todo!("port of workspace/runtime.ts:running")
}

/// Starts the workspace container (creating its network and container the first time). Concurrent calls
/// for one id share one start.
pub async fn start(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    todo!("port of workspace/runtime.ts:start")
}

pub async fn stop(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    todo!("port of workspace/runtime.ts:stop")
}

pub async fn restart(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    todo!("port of workspace/runtime.ts:restart")
}

/// Deletes everything a workspace has; returns what it removed. Safe to call again.
pub async fn destroy(app: &AppState, id: &str) -> Result<Vec<String>, RuntimeError> {
    todo!("port of workspace/runtime.ts:destroy")
}

/// Startup sweep of what is left of workspaces that no longer exist.
pub async fn sweep_orphans(app: &AppState) -> Result<Vec<String>, RuntimeError> {
    todo!("port of workspace/runtime.ts:sweepOrphans")
}

/// For the databases group: the workspace network exists and the API is on it.
pub async fn workspace_network(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    todo!("port of workspace/runtime.ts:workspaceNetwork")
}

/// Fixed address of a database sidecar (mariadb, mysql, postgres, mongo, redis) on its workspace network.
pub fn service_ip(app: &AppState, id: &str, host: &str) -> Option<String> {
    let ws = get_workspace(app, id)?;
    let n = SERVICES.iter().find(|(h, _)| *h == host)?.1;
    Some(subnet(ws.net).ip(n))
}

/// The workspace's address for the preview relay.
pub fn relay_address(app: &AppState, id: &str) -> Option<String> {
    get_workspace(app, id).map(|ws| subnet(ws.net).workspace)
}

/// The IP the API listens on: with workspaces on, its address on its own network (`API_SERVICE_NAME`,
/// default `api`), never a workspace network; otherwise 0.0.0.0.
pub async fn bind_address() -> String {
    if !WS.enabled {
        return "0.0.0.0".into();
    }
    let name = std::env::var("API_SERVICE_NAME").unwrap_or_else(|_| "api".into());
    match tokio::net::lookup_host((name.as_str(), 0)).await {
        Ok(addrs) => addrs.filter(|a| a.is_ipv4()).map(|a| a.ip().to_string()).next().unwrap_or_else(|| "0.0.0.0".into()),
        Err(_) => "0.0.0.0".into(),
    }
}

/// At startup (workspaces on): file access for the databases group, resolv.conf, fresh idle periods for
/// running workspaces, the reaper every minute and the orphan sweep. Returns at once when workspaces are off.
pub async fn init_workspaces(app: &AppState) -> anyhow::Result<()> {
    if !WS.enabled {
        return Ok(());
    }
    todo!("port of workspace/runtime.ts:initWorkspaces")
}
