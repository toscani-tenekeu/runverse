//! Real shells in the workspace (port of `api/src/workspace/terminal.ts`): `docker exec -it` with a TTY,
//! bridged to a WebSocket at /api/workspaces/{id}/terminal (reached through `routes::workspace_upgrade`).
//! Browser to server: binary frames are keystrokes; text frames are JSON {type:'resize',cols,rows},
//! {type:'close'}, {type:'ping'}. Server to browser: binary frames are screen output; text frames
//! {type:'session',id}, {type:'exit'}, {type:'error',message}. A shell outlives its socket for 2 minutes,
//! so reloading the page reattaches to it (dev server still running).

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::FromRequestParts;
use axum::extract::Request;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, WriteHalf};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

use super::config::container_name;
use super::devserver::DEV_LOG_COMMAND;
use super::docker::{DEFAULT_TIMEOUT, ExecStream};
use super::runtime::{start, touch};
use crate::error::to_js_json;
use crate::limits::config::LIMITS;
use crate::state::AppState;

pub const DETACHED_MS: u64 = 2 * 60_000;
pub const REPLAY_BYTES: usize = 64 * 1024;
pub const MAX_PAYLOAD: usize = 1024 * 1024;

/// The browser socket a shell is attached to: frames go through its writer task.
struct Attached {
    /// Which connection this is (a reattach replaces it).
    conn: u64,
    tx: mpsc::UnboundedSender<Message>,
}

struct SessionState {
    replay: VecDeque<Bytes>,
    replay_size: usize,
    ws: Option<Attached>,
    /// The hang-up of a detached shell.
    timer: Option<AbortHandle>,
    /// The task that reads the shell's output.
    reader: Option<AbortHandle>,
}

struct Inner {
    sid: String,
    workspace: String,
    exec_id: String,
    input: tokio::sync::Mutex<Option<WriteHalf<ExecStream>>>,
    state: Mutex<SessionState>,
}

/// One shell. Cheap to clone.
#[derive(Clone)]
pub struct Session(Arc<Inner>);

/// Open shells by session id.
#[derive(Default)]
pub struct Sessions {
    pub map: Mutex<HashMap<String, Session>>,
}

static CONNECTIONS: AtomicU64 = AtomicU64::new(1);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn text(v: &Value) -> Message {
    Message::Text(Utf8Bytes::from(String::from_utf8_lossy(&to_js_json(v)).into_owned()))
}

fn close(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame { code, reason: Utf8Bytes::from(reason.to_string()) }))
}

/// `Math.floor(Number(v))` if a positive finite number (at most `max`), else `d`.
fn size(v: Option<&Value>, d: u32, max: u32) -> u32 {
    let n = match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => crate::config::js_number(s),
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Null) => 0.0,
        _ => f64::NAN,
    }
    .floor();
    if n.is_finite() && n > 0.0 { n.min(f64::from(max)) as u32 } else { d }
}

fn size_q(v: Option<&str>, d: u32, max: u32) -> u32 {
    // `Number(null)` is 0 (a missing parameter), so the default.
    size(Some(&v.map_or(Value::Null, |s| Value::String(s.to_string()))), d, max)
}

impl Session {
    fn st(&self) -> std::sync::MutexGuard<'_, SessionState> {
        lock(&self.0.state)
    }

    /// Ends the shell's stream (`stream.destroy()`).
    fn destroy_stream(&self) {
        if let Some(r) = self.st().reader.take() {
            r.abort();
        }
        let s = self.clone();
        tokio::spawn(async move {
            s.0.input.lock().await.take();
        });
    }

    fn clear_timer(&self) {
        if let Some(t) = self.st().timer.take() {
            t.abort();
        }
    }

    fn arm_timer(&self, app: &AppState) {
        let (s, app) = (self.clone(), app.clone());
        let task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(DETACHED_MS)).await;
            hang_up(&app, &s).await;
        });
        if let Some(old) = self.st().timer.replace(task.abort_handle()) {
            old.abort();
        }
    }
}

/// Takes over an upgrade request already checked by `workspace_upgrade` (owner token, sign-in) and
/// answers it with the WebSocket handshake (101), then bridges it to a shell.
pub async fn handle_terminal(app: AppState, id: String, req: Request) -> Response {
    let (mut parts, _) = req.into_parts();
    // `searchParams.get`: the first value of each name.
    let mut query: HashMap<String, String> = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(parts.uri.query().unwrap_or("").as_bytes()).into_owned() {
        query.entry(k).or_insert(v);
    }
    let upgrade = match WebSocketUpgrade::from_request_parts(&mut parts, &app).await {
        Ok(u) => u,
        Err(rejection) => return rejection.into_response(),
    };
    upgrade.max_message_size(MAX_PAYLOAD).max_frame_size(MAX_PAYLOAD).on_upgrade(move |socket| connect(app, id, query, socket))
}

/// Hangs the shell up (SIGHUP: bash passes it on to its jobs, like closing a terminal window).
async fn hang_up(app: &AppState, s: &Session) {
    lock(&app.workspace.terminals.map).remove(&s.0.sid);
    s.clear_timer();
    let cmd = ["sh", "-c", "f=/tmp/.rv-sessions/$1; [ -f \"$f\" ] && kill -HUP \"$(cat \"$f\")\"; rm -f \"$f\"", "sh", s.0.sid.as_str()];
    let _ = app.workspace.docker.exec_input(&container_name(&s.0.workspace), &cmd, None, Duration::from_secs(5)).await;
    s.destroy_stream();
}

/// Bridges a browser socket to a shell: replays the recent screen, then passes frames both ways.
async fn attach(app: &AppState, s: &Session, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    // The writer: frames from anywhere (shell output, a newer tab's close) go out in order.
    let writer = tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            let is_close = matches!(m, Message::Close(_));
            if sink.send(m).await.is_err() || is_close {
                break;
            }
        }
    });
    let conn = CONNECTIONS.fetch_add(1, Ordering::Relaxed);
    s.clear_timer();
    {
        let mut st = s.st();
        if let Some(old) = st.ws.take() {
            let _ = old.tx.send(close(4000, "Opened somewhere else"));
        }
        let _ = tx.send(text(&json!({ "type": "session", "id": s.0.sid })));
        if !st.replay.is_empty() {
            let all: Vec<u8> = st.replay.iter().flat_map(|b| b.iter().copied()).collect();
            let _ = tx.send(Message::Binary(Bytes::from(all)));
        }
        st.ws = Some(Attached { conn, tx: tx.clone() });
    }
    let mine = |s: &Session| s.st().ws.as_ref().is_some_and(|a| a.conn == conn);
    while let Some(Ok(msg)) = stream.next().await {
        if !mine(s) {
            continue;
        }
        match msg {
            Message::Binary(data) => {
                touch(app, &s.0.workspace);
                if let Some(w) = s.0.input.lock().await.as_mut() {
                    let _ = w.write_all(&data).await;
                }
            }
            Message::Text(t) => {
                let Ok(msg) = serde_json::from_str::<Value>(t.as_str()) else { continue };
                match msg.get("type").and_then(Value::as_str) {
                    Some("resize") => {
                        let path = format!("/exec/{}/resize?h={}&w={}", s.0.exec_id, size(msg.get("rows"), 24, 200), size(msg.get("cols"), 80, 500));
                        let app = app.clone();
                        tokio::spawn(async move {
                            let _ = app.workspace.docker.call::<Value>("POST", &path, None).await;
                        });
                    }
                    Some("close") => {
                        let (app, s) = (app.clone(), s.clone());
                        tokio::spawn(async move { hang_up(&app, &s).await });
                    }
                    _ => {}
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    // The socket closed.
    let still_mine = {
        let mut st = s.st();
        if st.ws.as_ref().is_some_and(|a| a.conn == conn) {
            st.ws = None;
            true
        } else {
            false
        }
    };
    if still_mine && lock(&app.workspace.terminals.map).contains_key(&s.0.sid) {
        s.arm_timer(app);
    }
    drop(tx);
    let _ = writer.await;
}

/// Sends `{type:'error', message}` and closes with 1011.
async fn fail(mut socket: WebSocket, message: &str, code: u16) {
    let _ = socket.send(text(&json!({ "type": "error", "message": message }))).await;
    let _ = socket.send(close(code, "")).await;
}

async fn connect(app: AppState, id: String, q: HashMap<String, String>, socket: WebSocket) {
    if let Some(existing) = q.get("session").and_then(|sid| lock(&app.workspace.terminals.map).get(sid).cloned())
        && existing.0.workspace == id
    {
        attach(&app, &existing, socket).await;
        return;
    }
    let max = LIMITS.terminals_per_workspace;
    let open = lock(&app.workspace.terminals.map).values().filter(|s| s.0.workspace == id).count();
    if open as f64 >= max {
        fail(socket, &format!("{} terminals at most. Close one first.", crate::config::js_fmt(max)), 4429).await;
        return;
    }
    let cols = size_q(q.get("cols").map(String::as_str), 80, 500);
    let rows = size_q(q.get("rows").map(String::as_str), 24, 200);
    match open_shell(&app, &id, &q, cols, rows).await {
        Ok(s) => attach(&app, &s, socket).await,
        Err(message) => fail(socket, &message, 1011).await,
    }
}

/// Starts the workspace and a shell in it, registered and reading.
async fn open_shell(app: &AppState, id: &str, q: &HashMap<String, String>, cols: u32, rows: u32) -> Result<Session, String> {
    start(app, id).await.map_err(|e| e.to_string())?;
    let sid = crate::util::random_base64url(9);
    let cmd: Vec<&str> = if q.get("view").map(String::as_str) == Some("dev") { DEV_LOG_COMMAND.to_vec() } else { vec!["/usr/local/bin/rv-shell"] };
    let d = &app.workspace.docker;
    let created: Value = d
        .call(
            "POST",
            &format!("/containers/{}/exec", container_name(id)),
            Some(&json!({
                "AttachStdin": true, "AttachStdout": true, "AttachStderr": true, "Tty": true,
                "User": "1000:1000", "WorkingDir": "/workspace",
                "Env": [format!("COLUMNS={cols}"), format!("LINES={rows}"), "TERM=xterm-256color", format!("RV_SESSION={sid}")],
                // view=dev: the "dev server" tab follows the dev server's log instead of opening a shell.
                "Cmd": cmd,
            })),
        )
        .await
        .map_err(|e| e.to_string())?;
    let exec_id = created.get("Id").and_then(Value::as_str).unwrap_or_default().to_string();
    let stream = d.exec_stream(&exec_id, true).await.map_err(|e| e.to_string())?;
    let (mut rd, wr) = tokio::io::split(stream);
    let s = Session(Arc::new(Inner {
        sid: sid.clone(),
        workspace: id.to_string(),
        exec_id: exec_id.clone(),
        input: tokio::sync::Mutex::new(Some(wr)),
        state: Mutex::new(SessionState { replay: VecDeque::new(), replay_size: 0, ws: None, timer: None, reader: None }),
    }));
    lock(&app.workspace.terminals.map).insert(sid.clone(), s.clone());
    let _ = d.docker("POST", &format!("/exec/{exec_id}/resize?h={rows}&w={cols}"), None, DEFAULT_TIMEOUT).await;
    let (a, session) = (app.clone(), s.clone());
    let reader = tokio::spawn(async move {
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match rd.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = Bytes::copy_from_slice(&buf[..n]);
                    let mut st = session.st();
                    st.replay_size += chunk.len();
                    st.replay.push_back(chunk.clone());
                    while st.replay_size > REPLAY_BYTES && st.replay.len() > 1 {
                        if let Some(old) = st.replay.pop_front() {
                            st.replay_size -= old.len();
                        }
                    }
                    if let Some(ws) = &st.ws {
                        let _ = ws.tx.send(Message::Binary(chunk));
                    }
                }
            }
        }
        end(&a, &session);
    });
    s.st().reader = Some(reader.abort_handle());
    Ok(s)
}

/// The shell ended by itself.
fn end(app: &AppState, s: &Session) {
    if lock(&app.workspace.terminals.map).remove(&s.0.sid).is_none() {
        return;
    }
    s.clear_timer();
    // A detached session (no browser attached) has no socket.
    if let Some(ws) = s.st().ws.take() {
        let _ = ws.tx.send(text(&json!({ "type": "exit" })));
        let _ = ws.tx.send(close(1000, ""));
    }
}

/// The workspace stopped: its shells are gone (`onStop` in the TS; called by `runtime::stop`/`destroy`).
pub fn drop_sessions(app: &AppState, workspace: &str) {
    let gone: Vec<Session> = {
        let mut map = lock(&app.workspace.terminals.map);
        let ids: Vec<String> = map.iter().filter(|(_, s)| s.0.workspace == workspace).map(|(k, _)| k.clone()).collect();
        ids.iter().filter_map(|k| map.remove(k)).collect()
    };
    for s in gone {
        s.clear_timer();
        s.destroy_stream();
        if let Some(ws) = s.st().ws.take() {
            let _ = ws.tx.send(close(1000, ""));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes() {
        assert_eq!(size_q(None, 80, 500), 80);
        assert_eq!(size_q(Some("120"), 80, 500), 120);
        assert_eq!(size_q(Some("9999"), 80, 500), 500);
        assert_eq!(size_q(Some("-3"), 80, 500), 80);
        assert_eq!(size_q(Some("abc"), 80, 500), 80);
        assert_eq!(size_q(Some("33.9"), 24, 200), 33);
        assert_eq!(size(Some(&json!(50.5)), 24, 200), 50);
        assert_eq!(size(None, 24, 200), 24);
    }
}
