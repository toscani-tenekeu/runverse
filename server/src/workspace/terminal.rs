//! Real shells in the workspace (port of `api/src/workspace/terminal.ts`): `docker exec -it` with a TTY,
//! bridged to a WebSocket at /api/workspaces/{id}/terminal (reached through `routes::workspace_upgrade`).
//! Browser to server: binary frames are keystrokes; text frames are JSON {type:'resize',cols,rows},
//! {type:'close'}, {type:'ping'}. Server to browser: binary frames are screen output; text frames
//! {type:'session',id}, {type:'exit'}, {type:'error',message}. A shell outlives its socket for 2 minutes.
#![allow(unused_variables)]

use std::collections::HashMap;
use std::sync::Mutex;

use axum::extract::Request;
use axum::response::Response;

use crate::state::AppState;

pub const DETACHED_MS: u64 = 2 * 60_000;
pub const REPLAY_BYTES: usize = 64 * 1024;
pub const MAX_PAYLOAD: usize = 1024 * 1024;

/// One shell (fields are the group's to define).
pub struct Session {}

/// Open shells by session id.
#[derive(Default)]
pub struct Sessions {
    pub map: Mutex<HashMap<String, Session>>,
}

/// Takes over an upgrade request already checked by `workspace_upgrade` (owner token, sign-in) and
/// answers it with the WebSocket handshake (101), then bridges it to a shell.
pub async fn handle_terminal(app: AppState, id: String, req: Request) -> Response {
    todo!("port of workspace/terminal.ts:handleTerminal")
}

/// The workspace stopped: its shells are gone (`onStop` in the TS; called by `runtime::stop`/`destroy`).
pub fn drop_sessions(app: &AppState, workspace: &str) {
    todo!("port of workspace/terminal.ts:dropSessions")
}
