//! Project workspaces: one sandboxed container per workspace (port of `api/src/workspace/`).
//! Owner group: **workspace**.

pub mod config;
pub mod cookies;
pub mod devserver;
pub mod docker;
pub mod files;
pub mod preview;
pub mod routes;
pub mod runtime;
pub mod templates;
pub mod terminal;

use crate::config::Config;
use crate::store::Store;

pub use routes::{guard_database_routes, router, workspace_upgrade};

/// The workspace group's state, held in `AppState::workspace`. Add fields here (this file is the group's own).
pub struct State {
    /// The Docker Engine client (shared with the databases and limits groups through `app.workspace.docker`).
    pub docker: docker::Docker,
    /// Runtime bookkeeping (activity, starts in progress).
    pub runtime: runtime::RuntimeState,
    /// Open terminal sessions.
    pub terminals: terminal::Sessions,
    /// Cookie names each preview set (cached from `preview_cookies`).
    pub cookies: cookies::CookieCache,
}

impl State {
    /// Creates the group's tables in runverse.db (`workspaces`, `preview_cookies`, `workspace_dev`), as the
    /// TS modules did when they were imported.
    pub fn new(_config: &Config, store: &Store) -> anyhow::Result<Self> {
        store.with_conn(|c| {
            c.execute_batch(
                "CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  template TEXT NOT NULL,
  net INTEGER NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS preview_cookies (
  ws TEXT NOT NULL,
  port INTEGER NOT NULL,
  name TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (ws, port, name)
);
CREATE TABLE IF NOT EXISTS workspace_dev (
  id TEXT PRIMARY KEY,
  autostart INTEGER NOT NULL DEFAULT 0,
  command TEXT NOT NULL
);",
            )
        })?;
        Ok(State { docker: docker::Docker::from_env(), runtime: runtime::RuntimeState::default(), terminals: terminal::Sessions::default(), cookies: cookies::CookieCache::default() })
    }
}
