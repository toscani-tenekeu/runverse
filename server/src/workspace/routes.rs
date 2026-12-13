//! Workspace routes (port of `api/src/workspace/routes.ts`), the guard in front of the databases routes,
//! and the WebSocket upgrade entry point.
#![allow(unused_variables)]

use axum::Router;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::json;

use super::config::WS;
use super::files::FsError;
use super::runtime::{self, RuntimeError};
use super::templates::available_templates;
use crate::body::Body;
use crate::error::{ApiError, json_response, message};
use crate::ratelimit::{HOUR, MINUTE, rate_limit};
use crate::state::AppState;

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
pub fn router(app: &AppState) -> Router<AppState> {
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

async fn create(State(app): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces")
}

async fn fork(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces/:id/fork")
}

async fn get_workspace(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: GET /api/workspaces/:id")
}

async fn delete_workspace(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: DELETE /api/workspaces/:id")
}

async fn extend(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces/:id/extend")
}

async fn claim(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces/:id/claim")
}

async fn start(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces/:id/start")
}

async fn stop(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces/:id/stop")
}

async fn restart(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces/:id/restart")
}

async fn heartbeat(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces/:id/heartbeat")
}

async fn ports(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: GET /api/workspaces/:id/ports")
}

async fn tree(State(app): State<AppState>, Path(id): Path<String>, Query(q): Query<FileQuery>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: GET /api/workspaces/:id/tree")
}

async fn read_file(State(app): State<AppState>, Path(id): Path<String>, Query(q): Query<FileQuery>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: GET /api/workspaces/:id/file")
}

/// The body is the raw file (application/octet-stream, up to 50 MB; text/plain also accepted).
async fn write_file(State(app): State<AppState>, Path(id): Path<String>, Query(q): Query<FileQuery>, headers: HeaderMap, body: Body) -> Response {
    todo!("port of workspace/routes.ts: PUT /api/workspaces/:id/file")
}

async fn fs_op(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> Response {
    todo!("port of workspace/routes.ts: POST /api/workspaces/:id/fs")
}

async fn zip(State(app): State<AppState>, Path(id): Path<String>, Query(q): Query<FileQuery>, headers: HeaderMap) -> Response {
    todo!("port of workspace/routes.ts: GET /api/workspaces/:id/zip")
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
