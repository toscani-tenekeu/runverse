//! Admin endpoint for scripts/rv-admin.sh (port of `api/src/limits/admin.ts`): a server of its own on the
//! API container's loopback only (127.0.0.1:ADMIN_PORT, 3002), reached with `docker compose exec api wget …`.
//! Answers are plain-text tables (or JSON with ?json=1).
#![allow(unused_variables)]

use crate::state::AppState;

/// `ago(ms)`: "45s", "12m", "3.5h".
pub fn ago(ms: f64) -> String {
    let s = (ms / 1000.0).round().max(0.0);
    if s < 120.0 {
        format!("{s}s")
    } else if s < 7200.0 {
        format!("{}m", (s / 60.0).round())
    } else {
        format!("{:.1}h", s / 3600.0)
    }
}

/// A plain-text table of rows (columns from the first row's keys, upper-cased headers).
pub fn table(rows: &[serde_json::Map<String, serde_json::Value>]) -> String {
    todo!("port of limits/admin.ts:table")
}

/// Handles one admin command: Ok(the answer as JSON), Err((status, message)).
pub async fn handle(app: &AppState, method: &str, path: &str, query: &[(String, String)]) -> Result<serde_json::Value, (u16, String)> {
    todo!("port of limits/admin.ts:handle")
}

/// Binds 127.0.0.1:ADMIN_PORT and serves the admin commands. Spawns; returns at once.
pub fn start_admin_server(app: &AppState) {
    todo!("port of limits/admin.ts:startAdminServer")
}
