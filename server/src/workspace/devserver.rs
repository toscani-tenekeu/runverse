//! The dev server: a command run detached in the workspace under a small supervisor (port of
//! `api/src/workspace/devserver.ts`). Its output goes to /tmp/.rv-dev/log, which the "dev server" terminal
//! tab follows. Routes: GET/PUT /api/workspaces/{id}/dev, POST /api/workspaces/{id}/dev/{action}.
#![allow(unused_variables)]

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::Response;
use serde::{Deserialize, Serialize};

use crate::body::Body;
use crate::state::AppState;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DevSettings {
    pub autostart: bool,
    pub command: String,
}

/// `{ state: 'running' | 'stopped' | 'exited', exitCode? }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevStatus {
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
}

/// The command the "dev server" terminal tab runs (follows the log).
pub const DEV_LOG_COMMAND: [&str; 3] = [
    "sh",
    "-c",
    "mkdir -p /tmp/.rv-sessions /tmp/.rv-dev; [ -n \"$RV_SESSION\" ] && echo $$ > \"/tmp/.rv-sessions/$RV_SESSION\"; touch /tmp/.rv-dev/log; exec tail -n 400 -F /tmp/.rv-dev/log 2>/dev/null",
];

/// What "Start on open" runs for a template unless the owner changes it.
pub fn default_command(template: &str) -> String {
    todo!("port of workspace/devserver.ts:defaultCommand")
}

pub fn dev_settings(app: &AppState, id: &str, template: &str) -> DevSettings {
    todo!("port of workspace/devserver.ts:devSettings")
}

pub fn save_dev_settings(app: &AppState, id: &str, s: &DevSettings) {
    todo!("port of workspace/devserver.ts:saveDevSettings")
}

pub fn forget_dev_settings(app: &AppState, id: &str) {
    todo!("port of workspace/devserver.ts:forgetDevSettings")
}

pub fn copy_dev_settings(app: &AppState, from: &str, to: &str) {
    todo!("port of workspace/devserver.ts:copyDevSettings")
}

pub async fn dev_status(app: &AppState, id: &str) -> DevStatus {
    todo!("port of workspace/devserver.ts:devStatus")
}

pub async fn start_dev(app: &AppState, id: &str, command: &str) -> anyhow::Result<()> {
    todo!("port of workspace/devserver.ts:startDev")
}

pub async fn stop_dev(app: &AppState, id: &str) -> anyhow::Result<()> {
    todo!("port of workspace/devserver.ts:stopDev")
}

/// Called by `runtime::start` when a workspace's container has just started (`onStart` in the TS):
/// "Start on open". Spawns its work; never fails.
pub fn on_start(app: &AppState, id: &str, template: &str) {
    todo!("port of workspace/devserver.ts:autostart")
}

/// At startup: forget settings of deleted workspaces, autostart dev servers of running ones.
pub async fn init(app: &AppState) {
    todo!("port of workspace/devserver.ts:registerDevServer (startup part)")
}

pub async fn get_dev(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    todo!("port of workspace/devserver.ts: GET /api/workspaces/:id/dev")
}

pub async fn put_dev(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> Response {
    todo!("port of workspace/devserver.ts: PUT /api/workspaces/:id/dev")
}

pub async fn dev_action(State(app): State<AppState>, Path((id, action)): Path<(String, String)>, headers: HeaderMap) -> Response {
    todo!("port of workspace/devserver.ts: POST /api/workspaces/:id/dev/:action")
}
