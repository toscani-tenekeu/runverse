//! Dev server previews (port of `api/src/workspace/preview.ts`): https://rv-<id>-<port>.<domain>/ is proxied
//! to <port> inside workspace <id>, through the relay in the container. The Host header is kept; WebSockets
//! (Vite/Next HMR) are passed through; cookies are fenced in (see `cookies`). A server of its own on
//! `WS.preview_port` (3001), started by `server::run` when workspaces are on.
#![allow(unused_variables)]

use crate::state::AppState;

/// The HTML page of a preview error (`page()` in the TS).
pub fn page(status: u16, title: &str, text: &str) -> String {
    format!(
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>{title}</title>\
<body style=\"font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1.5rem;color:#333\">\
<h1 style=\"font-size:20px\">{title}</h1><p>{text}</p><p style=\"color:#888;font-size:13px\">Runverse preview · {status}</p>"
    )
}

/// Binds `host:port` and serves previews until the process ends (keep-alive timeout 5 s). Spawns; returns at once.
pub fn start_preview_server(app: &AppState, host: String, port: u16) {
    todo!("port of workspace/preview.ts:startPreviewServer")
}
