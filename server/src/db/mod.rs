//! Databases inside each workspace (port of `api/src/db/`): sidecar containers (MariaDB, PostgreSQL,
//! MongoDB, Redis) on the workspace network, plus SQLite files in the project. Owner group: **databases**.
//!
//! For the workspace group (the TS `db/index.ts` contract):
//! - when a workspace opens: `start_dbs(app, id).await`; from the idle reaper: `stop_dbs(app, id).await`;
//! - when a workspace is deleted: `delete_dbs(app, id).await`; startup sweep: `sweep_dbs(app, exists, ours).await`;
//! - file access: `app.db.set_workspace_files(Arc<dyn WorkspaceFiles>)`.
#![allow(unused_variables)]

pub mod clients;
pub mod commands;
pub mod disk;
pub mod docker;
pub mod engines;
pub mod errors;
pub mod files;
pub mod manager;
pub mod mock;
pub mod mongo;
pub mod redis;
pub mod routes;
pub mod samples;
pub mod sql_ops;
pub mod sql_session;
pub mod store;
pub mod tar;

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use crate::config::Config;
use crate::state::AppState;

pub use errors::DbError;
pub use files::WorkspaceFiles;
pub use manager::{ensure_network, reconnect_running, start_dbs, stop_dbs};
pub use routes::router;

/// The databases group's state, held in `AppState::db`. Add fields here (this file is the group's own).
pub struct State {
    /// `$DATA_DIR/databases.db`: which engines each workspace has.
    pub store: store::DbStore,
    files: OnceLock<Arc<dyn WorkspaceFiles>>,
    /// Open clients per workspace and engine.
    pub clients: clients::Clients,
}

impl State {
    /// Opens `$DATA_DIR/databases.db` (creating `workspace_dbs`), as db/store.ts did on import.
    pub fn new(config: &Config, _store: &crate::store::Store) -> anyhow::Result<Self> {
        Ok(State { store: store::DbStore::open(&config.data_dir)?, files: OnceLock::new(), clients: clients::Clients::default() })
    }

    /// `setWorkspaceFiles`: the workspace group plugs in its file access (once, at init).
    pub fn set_workspace_files(&self, files: Arc<dyn WorkspaceFiles>) {
        let _ = self.files.set(files);
    }

    /// The workspace group's file access, or the built-in one (`RV_WS_FILES_DIR`, or Docker's archive API).
    pub fn files(&self) -> Arc<dyn WorkspaceFiles> {
        match self.files.get() {
            Some(f) => f.clone(),
            None => files::builtin(),
        }
    }
}

/// Removes every database of a workspace and its data (the workspace is being deleted). Safe to call
/// again. Returns what it removed; errors if something could not be removed.
pub async fn delete_dbs(app: &AppState, id: &str) -> anyhow::Result<Vec<String>> {
    todo!("port of db/index.ts:deleteDbs")
}

/// Startup sweep: database sidecars, disks and records of workspaces that no longer exist. `exists`: is a
/// workspace id still one of ours; `ours`: does a sidecar (labels, workspace id) belong to this install.
pub async fn sweep_dbs(
    app: &AppState,
    exists: &(dyn Fn(&str) -> bool + Send + Sync),
    ours: &(dyn Fn(&HashMap<String, String>, &str) -> bool + Send + Sync),
) -> anyhow::Result<Vec<String>> {
    todo!("port of db/index.ts:sweepDbs")
}
