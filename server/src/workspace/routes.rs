//! Workspace routes (port of `api/src/workspace/routes.ts`), the guard in front of the databases routes,
//! and the WebSocket upgrade entry point.

use std::sync::LazyLock;
use std::time::Duration;

use axum::Router;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures::StreamExt;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};

use super::config::{WS, container_name, preview_url};
use super::docker::DEFAULT_TIMEOUT;
use super::devserver::{DevSettings, copy_dev_settings, default_command, save_dev_settings};
use super::files::{self, FsError};
use super::runtime::{self, RuntimeError, WorkspaceRow};
use super::templates::{available_templates, template_by_id};
use crate::body::{Body, Parsed};
use crate::config::{js_fmt, js_round, now_ms};
use crate::error::{ApiError, ApiResult, json_response, message, no_content};
use crate::ratelimit::{HOUR, MINUTE, rate_limit};
use crate::state::AppState;
use crate::store::{LinkKind, Snippet, StoredSnippet};
use crate::validate::validate;

pub const DAY_MS: i64 = 86_400_000;
/// `EXPIRY` of workspace links.
pub const EXPIRY: &[(&str, i64)] = &[("1d", DAY_MS), ("7d", 7 * DAY_MS), ("15d", 15 * DAY_MS), ("20d", 20 * DAY_MS), ("30d", 30 * DAY_MS)];
/// A project lives at most this long from today.
pub const MAX_LIFE_MS: i64 = 30 * DAY_MS;

/// `?path=…&raw=…` of the file routes.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct FileQuery {
    pub path: Option<String>,
    pub raw: Option<String>,
}

/// `x-workspace-token` (only when it is a single string).
pub fn token_of(headers: &HeaderMap) -> Option<&str> {
    headers.get("x-workspace-token").and_then(|v| v.to_str().ok())
}

pub fn is_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// `fail(reply, e)`: FsError its status, Busy 503 `{ message, busy: true }`, FuelEmpty 402, others 502.
pub fn fail(e: RuntimeError) -> ApiError {
    match e {
        RuntimeError::Busy(m) => ApiError::json(503, json!({ "message": m, "busy": true })),
        RuntimeError::FuelEmpty(f) => ApiError::json(402, f.body()),
        other => ApiError::internal(other),
    }
}

pub fn fs_fail(e: FsError) -> ApiError {
    ApiError::new(e.status, e.message)
}

/// The workspace routes. With workspaces off, only GET /api/workspaces/templates exists (like the TS).
pub fn router(_app: &AppState) -> Router<AppState> {
    let r = Router::new().route("/api/workspaces/templates", get(templates));
    if !WS.enabled {
        return r;
    }
    let creates = WS.creates_per_hour;
    r.route("/api/workspaces", post(create).route_layer(rate_limit(creates, HOUR)))
        .route("/api/workspaces/{id}/fork", post(fork).route_layer(rate_limit(creates, HOUR)))
        .route("/api/workspaces/{id}", get(get_workspace).delete(delete_workspace))
        .route("/api/workspaces/{id}/extend", post(extend).route_layer(rate_limit(30.0, HOUR)))
        .route("/api/workspaces/{id}/claim", post(claim).route_layer(rate_limit(10.0, HOUR)))
        .route("/api/workspaces/{id}/start", post(start).route_layer(rate_limit(30.0, MINUTE)))
        .route("/api/workspaces/{id}/stop", post(stop).route_layer(rate_limit(30.0, MINUTE)))
        .route("/api/workspaces/{id}/restart", post(restart).route_layer(rate_limit(30.0, MINUTE)))
        .route("/api/workspaces/{id}/heartbeat", post(heartbeat))
        .route("/api/workspaces/{id}/ports", get(ports).route_layer(rate_limit(60.0, MINUTE)))
        .route("/api/workspaces/{id}/tree", get(tree))
        .route("/api/workspaces/{id}/file", get(read_file).put(write_file))
        .route("/api/workspaces/{id}/fs", post(fs_op))
        .route("/api/workspaces/{id}/dev", get(super::devserver::get_dev).put(super::devserver::put_dev))
        .route("/api/workspaces/{id}/dev/{action}", post(super::devserver::dev_action).route_layer(rate_limit(30.0, MINUTE)))
        .route("/api/workspaces/{id}/zip", get(zip))
}

async fn templates() -> Response {
    let list = if WS.enabled { available_templates() } else { vec![] };
    json_response(200, &json!({ "enabled": WS.enabled, "templates": list, "idleMinutes": (WS.idle_ms / 60_000.0 + 0.5).floor() }))
}

/// The workspace behind a link (`load()` in the TS). Err: the 404 (or 403 when `need_owner` and the request
/// does not carry the link's token).
pub(crate) struct Loaded {
    pub id: String,
    pub link: StoredSnippet,
    pub ws: WorkspaceRow,
    /// The request carries the link's token.
    pub owner: bool,
}

pub(crate) fn load(app: &AppState, id: &str, headers: &HeaderMap, need_owner: bool) -> Result<Loaded, ApiError> {
    let link = if is_id(id) { app.store.get(id)? } else { None };
    let ws = match &link {
        Some(l) if l.kind == "workspace" => runtime::get_workspace(app, id),
        _ => None,
    };
    let (Some(link), Some(ws)) = (link, ws) else {
        return Err(ApiError::new(404, "This workspace has expired or never existed."));
    };
    let owner = app.store.check_token(id, token_of(headers));
    if need_owner && !owner {
        return Err(ApiError::new(403, "Only the owner of this workspace can do that. Make your own copy to edit it."));
    }
    Ok(Loaded { id: id.to_string(), link, ws, owner })
}

/// The parsed body checked against a route schema (Fastify validates before the handler runs).
fn checked(body: Body, schema: &Value) -> Result<Value, ApiError> {
    let mut v = body.0.into_value();
    validate(schema, &mut v, "body").map_err(|m| ApiError::new(400, m))?;
    Ok(v)
}

fn expiry_ms(key: &str) -> i64 {
    EXPIRY.iter().find(|(k, _)| *k == key).map_or(7 * DAY_MS, |(_, ms)| *ms)
}

fn expiry_keys() -> Vec<&'static str> {
    EXPIRY.iter().map(|(k, _)| *k).collect()
}

fn empty_snippet(language: &str) -> Snippet {
    Snippet { language: language.to_string(), files: vec![], folders: vec![], stdin: String::new() }
}

fn ok(v: Value) -> Response {
    json_response(200, &v)
}

// While the workspace runs, changes go through the container itself: gVisor only tells file watchers
// (Vite, Next, nodemon, Django's reloader) about changes made inside the sandbox.
async fn in_container(app: &AppState, id: &str, cmd: &[&str], input: Option<Vec<u8>>) -> Result<(), ApiError> {
    let r = app.workspace.docker.exec_input(&container_name(id), cmd, input, DEFAULT_TIMEOUT).await.map_err(ApiError::internal)?;
    if r.code != 0 {
        static PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^(sh|mkdir|mv|rm|cat): ").unwrap());
        let cleaned = PREFIX.replace_all(&r.output, "");
        let msg = cleaned.trim().rsplit('\n').next().unwrap_or("").to_string();
        let lower = msg.to_lowercase();
        if lower.contains("quota") || lower.contains("space") {
            return Err(ApiError::new(507, "The workspace is full."));
        }
        return Err(ApiError::new(400, if msg.is_empty() { "That did not work.".to_string() } else { msg }));
    }
    Ok(())
}

fn at(rel: &str) -> String {
    format!("/workspace/{rel}")
}

/// `name.replace(/[^\w.-]/g, '_')`, per UTF-16 code unit as in JavaScript.
fn safe_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    out
}

static CREATE_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "type": "object", "required": ["template"], "additionalProperties": false,
        "properties": { "template": { "type": "string", "maxLength": 32 }, "expiresIn": { "type": "string", "enum": expiry_keys(), "default": "7d" } },
    })
});

async fn create(State(app): State<AppState>, body: Body) -> ApiResult {
    let v = checked(body, &CREATE_SCHEMA)?;
    let t = template_by_id(v["template"].as_str().unwrap_or(""));
    let Some(t) = t.filter(|t| available_templates().contains(t)) else {
        return Err(ApiError::new(400, "Unknown project template."));
    };
    let link = app.store.save(&empty_snippet(t.id), expiry_ms(v["expiresIn"].as_str().unwrap_or("7d")), LinkKind::Workspace)?;
    if let Err(e) = runtime::create_files(&app, &link.id, t.id, None).await {
        let _ = app.store.delete(&link.id, &link.delete_token);
        tracing::error!("{e}");
        return Err(ApiError::new(500, "The workspace could not be created. Try again in a moment."));
    }
    // New projects with a dev server start it when the workspace opens ("Start on open" on by default).
    let command = default_command(t.id);
    if t.port.is_some() && !command.is_empty() {
        save_dev_settings(&app, &link.id, &DevSettings { autostart: true, command });
    }
    Ok(json_response(201, &link))
}

static FORK_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    json!({ "type": "object", "additionalProperties": false, "properties": { "expiresIn": { "type": "string", "enum": expiry_keys(), "default": "7d" } } })
});

// Anyone with the link can make their own copy (dependencies included).
async fn fork(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> ApiResult {
    let v = checked(body, &FORK_SCHEMA)?;
    let w = load(&app, &id, &headers, false)?;
    let link = app.store.save(&empty_snippet(&w.ws.template), expiry_ms(v["expiresIn"].as_str().unwrap_or("7d")), LinkKind::Workspace)?;
    if let Err(e) = runtime::create_files(&app, &link.id, &w.ws.template, Some(&w.id)).await {
        let _ = app.store.delete(&link.id, &link.delete_token);
        tracing::error!("{e}");
        return Err(ApiError::new(500, "The copy could not be made. Try again in a moment."));
    }
    copy_dev_settings(&app, &w.id, &link.id);
    Ok(json_response(201, &link))
}

async fn get_workspace(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> ApiResult {
    let w = load(&app, &id, &headers, false)?;
    let template = match template_by_id(&w.ws.template) {
        Some(t) => serde_json::to_value(t).unwrap_or(Value::Null),
        None => json!({ "id": w.ws.template, "name": w.ws.template }),
    };
    let running = runtime::is_running(&app, &w.id).await.map_err(fail)?;
    Ok(ok(json!({
        "id": w.id, "template": template, "expiresAt": w.link.expires_at,
        "owner": w.owner, "running": running,
        "previewUrl": preview_url(&w.id, 0).replacen("-0.", "-{port}.", 1),
        "idleMinutes": js_round(app.hosted().idle_ms(&w.id, WS.idle_ms) / 60_000.0),
        "maxDays": js_round(MAX_LIFE_MS as f64 / DAY_MS as f64),
    })))
}

async fn delete_workspace(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, _body: Body) -> ApiResult {
    let w = load(&app, &id, &headers, true)?;
    // Everything goes, dev server settings included. If a step fails, the link is already expired and the reaper finishes the job.
    if let Err(e) = runtime::destroy(&app, &w.id).await {
        tracing::error!("{e}");
    }
    Ok(no_content())
}

static EXTEND_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    json!({ "type": "object", "required": ["days"], "additionalProperties": false, "properties": { "days": { "type": "integer", "minimum": 1, "maximum": 30 } } })
});

const HOUR_MS: i64 = 3_600_000;

/// New expiry when extending by `days`: never past `MAX_LIFE_MS` from now. None: already at the limit.
fn extended(expires_at: i64, now: i64, days: i64) -> (Option<i64>, i64) {
    let cap = now + MAX_LIFE_MS;
    let next = (expires_at.max(now) + days * DAY_MS).min(cap);
    // Less than an hour more is no extension: the project is already at the limit.
    ((next >= expires_at + HOUR_MS).then_some(next), cap)
}

// The owner keeps the project longer: `days` more, but never past MAX_LIFE from now.
async fn extend(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> ApiResult {
    let v = checked(body, &EXTEND_SCHEMA)?;
    let w = load(&app, &id, &headers, true)?;
    let days = v["days"].as_f64().unwrap_or(1.0) as i64;
    let (next, cap) = extended(w.link.expires_at, now_ms(), days);
    let Some(next) = next else {
        return Err(ApiError::json(
            400,
            json!({
                "message": format!("This project already lives as long as it can ({} days from today).", js_fmt(js_round(MAX_LIFE_MS as f64 / DAY_MS as f64))),
                "expiresAt": w.link.expires_at,
            }),
        ));
    };
    if !app.store.set_link_expiry(&w.id, next)? {
        return Err(ApiError::new(404, "This workspace has expired or never existed."));
    }
    Ok(ok(json!({ "expiresAt": next, "maxExpiresAt": cap })))
}

static CLAIM_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "type": "object", "required": ["key"], "additionalProperties": false,
        "properties": { "key": { "type": "string", "minLength": 24, "maxLength": 64, "pattern": "^[A-Za-z0-9_-]+$" } },
    })
});

// "Import a project": the recovery key (the link's owner token, 144 random bits) gives ownership to
// another browser. Strictly rate-limited per address, so keys can't be guessed here; never logged.
async fn claim(State(app): State<AppState>, Path(id): Path<String>, body: Body) -> ApiResult {
    let v = checked(body, &CLAIM_SCHEMA)?;
    let link = if is_id(&id) { app.store.get(&id)? } else { None };
    let ws = match &link {
        Some(l) if l.kind == "workspace" => runtime::get_workspace(&app, &id),
        _ => None,
    };
    // One answer for a wrong key and for a project that doesn't exist: nothing to learn by probing.
    let (Some(link), Some(ws)) = (link, ws) else {
        return Err(ApiError::new(403, "That link and recovery key do not match a project."));
    };
    if !app.store.check_token(&id, v["key"].as_str()) {
        return Err(ApiError::new(403, "That link and recovery key do not match a project."));
    }
    let name = template_by_id(&ws.template).map_or(ws.template.clone(), |t| t.name.to_string());
    Ok(ok(json!({ "id": id, "expiresAt": link.expires_at, "template": { "id": ws.template, "name": name } })))
}

async fn start(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, _body: Body) -> ApiResult {
    let w = load(&app, &id, &headers, true)?;
    runtime::start(&app, &w.id).await.map_err(fail)?;
    Ok(ok(json!({ "running": true })))
}

async fn stop(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, _body: Body) -> ApiResult {
    let w = load(&app, &id, &headers, true)?;
    runtime::stop(&app, &w.id).await.map_err(fail)?;
    Ok(ok(json!({ "running": false })))
}

async fn restart(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, _body: Body) -> ApiResult {
    let w = load(&app, &id, &headers, true)?;
    runtime::restart(&app, &w.id).await.map_err(fail)?;
    Ok(ok(json!({ "running": true })))
}

// Sent every minute while the editor is visible: an open, watched tab is not idle.
async fn heartbeat(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, _body: Body) -> ApiResult {
    let w = load(&app, &id, &headers, true)?;
    let up = runtime::is_running(&app, &w.id).await.map_err(fail)?;
    // x-rv-active: 0 means the tab is open but nobody typed, clicked or scrolled for a while: not activity.
    let active = headers.get("x-rv-active").map(|v| v.as_bytes()) != Some(b"0");
    if up && active {
        runtime::touch(&app, &w.id);
    }
    let why = if up { None } else { app.hosted().stopped_for(&w.id) };
    Ok(ok(match why {
        Some(why) => json!({ "running": up, "stoppedFor": "fuel", "message": why, "link": "/api/account" }),
        None => json!({ "running": up }),
    }))
}

/// Ports something listens on, from `/proc/net/tcp` and `/proc/net/tcp6` (state 0A), without the relay's 7070.
fn listening_ports(output: &str) -> Vec<u32> {
    let mut ports = std::collections::BTreeSet::new();
    for line in output.split('\n') {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.get(3) == Some(&"0A")
            && let Some(local) = f.get(1).filter(|l| l.contains(':'))
        {
            let hex = local.split(':').nth(1).unwrap_or("");
            // parseInt(hex, 16): the leading hex digits.
            let digits: String = hex.chars().take_while(char::is_ascii_hexdigit).collect();
            if let Ok(p) = u32::from_str_radix(&digits, 16) {
                ports.insert(p);
            }
        }
    }
    ports.remove(&7070);
    ports.into_iter().filter(|p| *p > 0).collect()
}

// Ports something listens on inside the workspace, so the preview can offer the dev server.
async fn ports(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> ApiResult {
    let w = load(&app, &id, &headers, false)?;
    if !runtime::is_running(&app, &w.id).await.map_err(fail)? {
        return Ok(ok(json!({ "running": false, "ports": [] })));
    }
    let output = app
        .workspace
        .docker
        .exec_collect(&container_name(&w.id), &["cat", "/proc/net/tcp", "/proc/net/tcp6"], "1000:1000", Duration::from_secs(5))
        .await
        .map(|r| r.output)
        .unwrap_or_default();
    Ok(ok(json!({ "running": true, "ports": listening_ports(&output) })))
}

async fn tree(State(app): State<AppState>, Path(id): Path<String>, Query(q): Query<FileQuery>, headers: HeaderMap) -> ApiResult {
    let w = load(&app, &id, &headers, false)?;
    let path = files::clean(q.path.as_deref()).map_err(fs_fail)?;
    let listing = files::list(&w.id, &path).await.map_err(fs_fail)?;
    Ok(json_response(200, &listing))
}

async fn read_file(State(app): State<AppState>, Path(id): Path<String>, Query(q): Query<FileQuery>, headers: HeaderMap) -> ApiResult {
    let w = load(&app, &id, &headers, false)?;
    let path = files::clean(q.path.as_deref()).map_err(fs_fail)?;
    let f = files::read_file(&w.id, &path).await.map_err(fs_fail)?;
    if q.raw.as_deref().is_some_and(|r| !r.is_empty()) {
        let name = safe_name(path.rsplit('/').next().unwrap_or(&path));
        let mut r = Response::new(axum::body::Body::from(f.content));
        r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
        if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename=\"{name}\"")) {
            r.headers_mut().insert(header::CONTENT_DISPOSITION, v);
        }
        return Ok(r);
    }
    let content = if f.binary { Value::Null } else { Value::String(String::from_utf8_lossy(&f.content).into_owned()) };
    Ok(ok(json!({ "size": f.size, "binary": f.binary, "mtime": f.mtime, "content": content })))
}

/// The body is the raw file (application/octet-stream, up to 50 MB; text/plain also accepted).
async fn write_file(State(app): State<AppState>, Path(id): Path<String>, Query(q): Query<FileQuery>, headers: HeaderMap, body: Body) -> ApiResult {
    let w = load(&app, &id, &headers, true)?;
    let data: Vec<u8> = match body.0 {
        Parsed::Raw(b) => b.to_vec(),
        Parsed::Text(s) | Parsed::Json(Value::String(s)) => s.into_bytes(),
        _ => return Err(ApiError::new(400, "Send the file content as application/octet-stream.")),
    };
    runtime::touch(&app, &w.id);
    let path = files::clean(q.path.as_deref()).map_err(fs_fail)?;
    if path.is_empty() {
        return Err(ApiError::new(400, "Pick a file."));
    }
    if runtime::is_running(&app, &w.id).await.map_err(fail)? {
        let target = at(&path);
        in_container(&app, &w.id, &["sh", "-c", "mkdir -p -- \"$(dirname -- \"$1\")\" && cat > \"$1\"", "sh", &target], Some(data)).await?;
        return Ok(ok(json!({ "ok": true })));
    }
    let mtime = files::write_file(&w.id, &path, &data).await.map_err(fs_fail)?;
    Ok(ok(json!({ "mtime": mtime })))
}

static FS_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "type": "object", "required": ["op", "path"], "additionalProperties": false,
        "properties": {
            "op": { "type": "string", "enum": ["mkdir", "move", "delete"] },
            "path": { "type": "string", "maxLength": 1024 },
            "to": { "type": "string", "maxLength": 1024 },
        },
    })
});

async fn fs_op(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> ApiResult {
    let v = checked(body, &FS_SCHEMA)?;
    let w = load(&app, &id, &headers, true)?;
    runtime::touch(&app, &w.id);
    let op = v["op"].as_str().unwrap_or("");
    let path = files::clean(v["path"].as_str()).map_err(fs_fail)?;
    if !path.is_empty() && runtime::is_running(&app, &w.id).await.map_err(fail)? {
        let to = if op == "move" { files::clean(v["to"].as_str()).map_err(fs_fail)? } else { String::new() };
        if op == "move" && (to.is_empty() || to == path || to.starts_with(&format!("{path}/"))) {
            return Err(ApiError::new(400, "That can't be moved there."));
        }
        let (p, t) = (at(&path), at(&to));
        let cmd: Vec<&str> = match op {
            "mkdir" => vec!["mkdir", "--", &p],
            "delete" => vec!["rm", "-rf", "--", &p],
            _ => vec![
                "sh",
                "-c",
                "if [ -e \"$2\" ]; then echo \"$2 already exists\" >&2; exit 1; fi; mkdir -p -- \"$(dirname -- \"$2\")\" && mv -- \"$1\" \"$2\"",
                "sh",
                &p,
                &t,
            ],
        };
        in_container(&app, &w.id, &cmd, None).await?;
        return Ok(ok(json!({ "ok": true })));
    }
    match op {
        "mkdir" => files::make_dir(&w.id, &path).await,
        "move" => {
            let to = files::clean(v["to"].as_str()).map_err(fs_fail)?;
            files::move_path(&w.id, &path, &to).await
        }
        _ => files::remove(&w.id, &path).await,
    }
    .map_err(fs_fail)?;
    Ok(ok(json!({ "ok": true })))
}

async fn zip(State(app): State<AppState>, Path(id): Path<String>, Query(q): Query<FileQuery>, headers: HeaderMap) -> ApiResult {
    let w = load(&app, &id, &headers, false)?;
    // Outside the TS's try: a bad path reaches the root error handler (502).
    let path = files::clean(q.path.as_deref()).map_err(ApiError::internal)?;
    let base = if path.is_empty() { format!("runverse-{}-{}", w.ws.template, w.id) } else { path.rsplit('/').next().unwrap_or(&path).to_string() };
    let name = safe_name(&base);
    let (writer, reader) = tokio::io::duplex(64 * 1024);
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<anyhow::Result<()>>();
    let ws_id = w.id.clone();
    tokio::spawn(async move {
        let _ = done_tx.send(files::zip_to(&ws_id, &path, writer).await);
    });
    // The archive, then an error (which cuts the response short) if the zip failed.
    let tail = futures::stream::once(async move {
        match done_rx.await {
            Ok(Ok(())) | Err(_) => None,
            Ok(Err(e)) => {
                tracing::debug!("zip: {e:#}");
                Some(Err(std::io::Error::other(e.to_string())))
            }
        }
    })
    .filter_map(futures::future::ready);
    let stream = tokio_util::io::ReaderStream::new(reader).chain(tail);
    let mut r = Response::new(axum::body::Body::from_stream(stream));
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename=\"{name}.zip\"")) {
        r.headers_mut().insert(header::CONTENT_DISPOSITION, v);
    }
    Ok(r)
}

/// `guardDatabaseRoutes`: the databases routes (/api/ws/<id>/…) belong to a workspace; only its owner may
/// use them. A middleware on the whole app (runs after the sign-in and CSRF checks).
pub async fn guard_database_routes(State(app): State<AppState>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let Some(rest) = path.strip_prefix("/api/ws/") else { return next.run(req).await };
    let Some(slash) = rest.find('/') else { return next.run(req).await };
    let raw = &rest[..slash];
    if raw.is_empty() {
        return next.run(req).await;
    }
    let id = percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned();
    let link = if is_id(&id) { app.store.get(&id).ok().flatten() } else { None };
    if !WS.enabled || !is_id(&id) || link.is_none_or(|l| l.kind != "workspace") || runtime::get_workspace(&app, &id).is_none() {
        return message(404, "Databases belong to a project workspace, and this one does not exist.");
    }
    if !app.store.check_token(&id, token_of(req.headers())) {
        return message(403, "Only the owner of this workspace can use its databases.");
    }
    next.run(req).await
}

/// Every request with `Connection: upgrade` comes here before routing (Node's 'upgrade' event): terminal
/// WebSockets at /api/workspaces/<id>/terminal?token=…; anything else is refused.
pub async fn workspace_upgrade(app: AppState, req: Request) -> Response {
    let deny = |code: StatusCode| (code, [(header::CONNECTION, "close")]).into_response();
    let path = req.uri().path().to_string();
    let id = path.strip_prefix("/api/workspaces/").and_then(|r| r.strip_suffix("/terminal")).filter(|id| is_id(id)).map(str::to_string);
    let Some(id) = id.filter(|_| WS.enabled) else { return deny(StatusCode::NOT_FOUND) };
    let cookie = req.headers().get(header::COOKIE).and_then(|v| v.to_str().ok());
    let signed_out = match (app.auth.is_enabled(), app.auth.valid_session(cookie)) {
        (Ok(true), Ok(valid)) => !valid,
        (Ok(false), _) => false,
        _ => true,
    };
    if signed_out {
        return deny(StatusCode::UNAUTHORIZED);
    }
    let query = req.uri().query().unwrap_or("");
    let token = url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == "token").map(|(_, v)| v.into_owned());
    let link = app.store.get(&id).ok().flatten();
    if link.is_none_or(|l| l.kind != "workspace") || !app.store.check_token(&id, token.as_deref()) {
        return deny(StatusCode::FORBIDDEN);
    }
    super::terminal::handle_terminal(app, id, req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers() {
        assert_eq!(safe_name("my file (1).txt"), "my_file__1_.txt");
        assert_eq!(safe_name("é😀.js"), "___.js");
        assert_eq!(expiry_ms("30d"), 30 * DAY_MS);
        assert_eq!(expiry_ms("?"), 7 * DAY_MS);
        let out = "  sl  local_address rem_address   st\r\n   0: 00000000:1F90 00000000:0000 0A 00000000\r\n   1: 0100007F:1B9E 00000000:0000 0A\r\n   2: 00000000:0050 0100007F:9C40 01\r\n   3: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A\r\n";
        assert_eq!(listening_ports(out), vec![5173, 8080]);
        assert!(is_id("abcd1234") && !is_id("ABCD1234") && !is_id("abc"));
    }

    #[test]
    fn extensions() {
        let now = 1_000 * DAY_MS;
        assert_eq!(extended(now + DAY_MS, now, 3), (Some(now + 4 * DAY_MS), now + MAX_LIFE_MS));
        // An expired link counts from now; never past 30 days from now.
        assert_eq!(extended(now - DAY_MS, now, 30).0, Some(now + MAX_LIFE_MS));
        assert_eq!(extended(now + MAX_LIFE_MS - 10_000, now, 1).0, None);
    }
}
