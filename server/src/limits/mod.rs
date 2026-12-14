//! Fair sharing and abuse limits (port of `api/src/limits/`): request hooks in front of every route, the
//! waiting room, CPU abuse, bans, and the admin endpoint. Owner group: **limits-fuel**.
//!
//! The runtime's hooks of the TS (`hooks.idleLimitMs`, `hooks.canStart`, `hooks.afterStart`, `onStop`) are
//! direct calls made by `workspace::runtime`: [`idle_limit_ms`], [`slots::can_start`],
//! [`abuse::after_start`], [`slots::released`].

pub mod abuse;
pub mod admin;
pub mod config;
pub mod identity;
pub mod ratelimit;
pub mod slots;
pub mod store;
pub mod turnstile;

use std::sync::LazyLock;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Request, State as AxState};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use http_body_util::BodyExt;
use regex::Regex;
use serde_json::{Value, json};

use self::config::LIMITS;
use self::identity::{Visitor, visitor_of};
use self::ratelimit::RouteClass;
use crate::config::{Config, js_fmt};
use crate::error::{json_response, message};
use crate::hosted::Req;
use crate::state::AppState;
use crate::store::Store;
use crate::workspace::config::WS;

/// The limits group's state, held in `AppState::limits`. Add fields here (this file is the group's own).
pub struct State {
    pub rates: ratelimit::RateState,
    pub slots: slots::Slots,
    pub abuse: abuse::AbuseState,
}

impl State {
    /// Creates the group's tables (`ws_owners`, `bans`, `ws_flags`).
    pub fn new(_config: &Config, store: &Store) -> anyhow::Result<Self> {
        store::create_tables(store)?;
        Ok(State { rates: Default::default(), slots: Default::default(), abuse: Default::default() })
    }
}

/// The idle limit of a workspace (ms), or the install's current one: `hooks.idleLimitMs`.
/// With workspaces off it is `WS_IDLE_MINUTES` (the runtime's default hook).
pub fn idle_limit_ms(app: &AppState, id: Option<&str>) -> f64 {
    if !WS.enabled {
        return WS.idle_ms;
    }
    let load = slots::idle_limit_ms(app, true);
    match id {
        Some(id) => app.hosted().idle_ms(id, load),
        None => load,
    }
}

fn is_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

fn token_of(headers: &HeaderMap) -> Option<&str> {
    headers.get("x-workspace-token").and_then(|v| v.to_str().ok())
}

fn with_header(mut r: Response, name: &'static str, value: String) -> Response {
    if let Ok(v) = value.parse() {
        r.headers_mut().insert(name, v);
    }
    r
}

fn too_many(wait: u64) -> Response {
    let body = json!({ "message": format!("Slow down a little: too many requests. Try again in {wait} s."), "retryAfter": wait, "limit": "rate" });
    with_header(json_response(429, &body), "retry-after", wait.to_string())
}

fn banned(app: &AppState, v: &Visitor) -> Option<Response> {
    let b = store::ban_for(app, v)?;
    let until = b
        .expires_at
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(|d| format!(" until {} UTC", d.format("%Y-%m-%d %H:%M")))
        .unwrap_or_default();
    Some(json_response(403, &json!({ "message": format!("This address or browser is blocked from Runverse{until}."), "limit": "banned" })))
}

/// Keeps `guard` alive until the response body has been sent (or dropped): `reply.raw.on('close', release)`.
fn hold<G: Send + Sync + 'static>(res: Response, guard: G) -> Response {
    let (parts, body) = res.into_parts();
    let body = body.map_frame(move |f| {
        let _ = &guard;
        f
    });
    Response::from_parts(parts, Body::new(body))
}

async fn running_sidecars(app: &AppState, ws: &str) -> Vec<String> {
    let filters = crate::workspace::docker::filters(&json!({ "label": ["runverse.db=1", format!("runverse.workspace={ws}")] }));
    let list: Vec<Value> = app.workspace.docker.call("GET", &format!("/containers/json?filters={filters}"), None).await.unwrap_or_default();
    list.iter().filter_map(|c| c.pointer("/Labels/runverse.engine").and_then(Value::as_str)).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

/// The onRequest hook of limits/index.ts (rates, bans, create and run caps, the start gate and queue, the
/// databases cap) and its onSend hook (who made each new workspace). The outermost hook of the app.
pub async fn middleware(AxState(app): AxState<AppState>, req: Request, next: Next) -> Response {
    let (mut parts, body) = req.into_parts();
    let path = parts.uri.path().to_string();
    let method = parts.method.clone();
    let Some(cls) = ratelimit::classify(&method, &path) else { return next.run(Request::from_parts(parts, body)).await };
    let v = visitor_of(&mut parts);

    let wait = app.limits.rates.take(&v.key, cls);
    if wait > 0 {
        return too_many(wait);
    }
    if let Some(b) = &v.browser {
        let wait = app.limits.rates.take(&format!("b:{b}"), cls);
        if wait > 0 {
            return too_many(wait);
        }
    }
    let req = Request::from_parts(parts, body);

    match cls {
        RouteClass::Create => {
            if let Some(r) = banned(&app, &v) {
                return r;
            }
            if path == "/api/snippets" {
                return next.run(req).await;
            }
            let hooks_req = Req { headers: req.headers(), visitor: &v };
            let plan = app.hosted().account_of(hooks_req).and_then(|a| app.hosted().account_limits(&a));
            if let Some(plan) = plan {
                if plan.kept_now >= plan.kept {
                    return json_response(429, &json!({
                        "limit": "workspaces", "link": "/api/account",
                        "message": format!("{} keeps up to {} projects. Delete one you no longer need (My projects), or move to a bigger plan.", plan.plan, js_fmt(plan.kept)),
                    }));
                }
            } else if store::owned_count(&app, &v).unwrap_or(0) as f64 >= LIMITS.workspaces_per_visitor {
                return json_response(429, &json!({
                    "limit": "workspaces",
                    "message": format!("You already have {} projects. Delete one you no longer need (My projects) to make a new one.", js_fmt(LIMITS.workspaces_per_visitor)),
                }));
            }
            let token = req.headers().get("x-turnstile-token").and_then(|t| t.to_str().ok());
            if let Some(problem) = turnstile::verify_turnstile(&app.http, token, &v.ip).await {
                return json_response(403, &json!({ "message": problem, "limit": "turnstile" }));
            }
            let Some(guard) = app.limits.rates.creates.acquire(Duration::from_secs(60)).await else {
                let body = json!({ "message": "Many projects are being made right now. Try again in a moment.", "busy": true, "limit": "creates" });
                return with_header(json_response(503, &body), "retry-after", "30".into());
            };
            let res = on_send(&app, &v, &method, &path, next.run(req).await).await;
            return hold(res, guard);
        }
        RouteClass::Run => {
            if let Some(r) = banned(&app, &v) {
                return r;
            }
            return match app.limits.rates.runs.acquire(&v.key) {
                Ok(guard) => hold(next.run(req).await, guard),
                Err(msg) => with_header(json_response(429, &json!({ "message": msg, "retryAfter": 3, "limit": "runs" })), "retry-after", "3".into()),
            };
        }
        _ => {}
    }

    static START: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/api/workspaces/([a-z0-9]{8})/start$").unwrap());
    static DB: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/api/ws/([a-z0-9]{8})/db/(?:([a-z]+)(?:/(start|restart))?|start)$").unwrap());

    if method == Method::POST
        && WS.enabled
        && let Some(id) = START.captures(&path).map(|c| c[1].to_string())
    {
        let link = app.store.get(&id).ok().flatten();
        if link.is_some_and(|l| l.kind == "workspace") && app.store.check_token(&id, token_of(req.headers()))
            && let Some(r) = start_gate(&app, &v, &id, req.headers()).await {
                return r;
            }
        return next.run(req).await;
    }

    if method == Method::POST
        && let Some(c) = DB.captures(&path)
        && app.store.check_token(&c[1], token_of(req.headers()))
    {
        let ws = c[1].to_string();
        let engine = c.get(2).map(|m| m.as_str().to_string());
        let action = c.get(3).map(|m| m.as_str());
        let adding = engine.as_deref().is_some_and(|e| ["mariadb", "postgres", "mongo", "redis"].contains(&e)) && matches!(action, Some("start") | None);
        if adding && let Some(engine) = engine {
            let up = running_sidecars(&app, &ws).await;
            if !up.contains(&engine) && up.len() as f64 >= LIMITS.db_running_per_workspace {
                return json_response(409, &json!({
                    "limit": "databases",
                    "message": format!("{} databases can run at once in a project. Stop one ({}) first.", js_fmt(LIMITS.db_running_per_workspace), up.join(", ")),
                }));
            }
        }
    }
    next.run(req).await
}

/// Starting a workspace: bans, cooldown after abuse, the per-visitor running cap, then a slot or the queue.
/// Some(response) answers the request here.
async fn start_gate(app: &AppState, v: &Visitor, id: &str, headers: &HeaderMap) -> Option<Response> {
    if let Some(r) = banned(app, v) {
        return Some(r);
    }
    if let Some(cool) = abuse::cooldown(app, id) {
        return Some(json_response(423, &json!({ "message": cool, "limit": "flagged" })));
    }
    let up = match slots::running_now(app, false).await {
        Ok(up) => up,
        Err(e) => return Some(crate::error::ApiError::internal(e).into_response()),
    };
    let is_up = up.iter().any(|x| x == id);
    // Only the owner's key moves a project to an account; before the fuel check, which depends on it.
    if app.store.check_token(id, crate::workspace::routes::token_of(headers)) {
        app.hosted().adopt(Req { headers, visitor: v }, id);
    }
    if !is_up && let Err(e) = app.hosted().start_gate(id) {
        return Some(e.response());
    }
    let account = if is_up { None } else { app.hosted().project_account(id) };
    let plan = account.as_deref().and_then(|a| app.hosted().account_limits(a));
    if let (Some(plan), Some(account)) = (plan, account.as_deref()) {
        let mine: Vec<&String> = up.iter().filter(|x| *x != id && app.hosted().project_account(x).as_deref() == Some(account)).collect();
        if mine.len() as f64 >= plan.running {
            return Some(json_response(429, &json!({
                "limit": "running", "running": mine, "queued": [], "link": "/api/account",
                "message": format!("{} runs up to {} projects at once. Stop one of them to start this one.", plan.plan, js_fmt(plan.running)),
            })));
        }
    } else if !is_up {
        let (running, queued) = match slots::visitor_load(app, v, Some(id)).await {
            Ok(l) => l,
            Err(e) => return Some(crate::error::ApiError::internal(e).into_response()),
        };
        if (running.len() + queued.len()) as f64 >= LIMITS.running_per_visitor {
            return Some(json_response(429, &json!({
                "limit": "running", "running": running, "queued": queued,
                "message": format!("You already have {} projects running. Stop one of them to start this one.", js_fmt(LIMITS.running_per_visitor)),
            })));
        }
    }
    match slots::request_slot(app, id, v).await {
        Ok(slots::Slot::Run) => None,
        Ok(slots::Slot::Queued(q)) => {
            let mut body = json!({ "running": false, "queued": true, "status": "queued" });
            if let (Value::Object(b), Ok(Value::Object(extra))) = (&mut body, serde_json::to_value(&q)) {
                b.extend(extra);
            }
            Some(json_response(202, &body))
        }
        Err(slots::SlotError::QueueFull(e)) => {
            let body = json!({ "message": e.0, "busy": true, "limit": "queue" });
            Some(with_header(json_response(503, &body), "retry-after", "120".into()))
        }
        Err(slots::SlotError::Runtime(e)) => Some(crate::error::ApiError::internal(e).into_response()),
    }
}

/// The onSend hook: who made each new workspace (POST /api/workspaces and …/fork answered 201).
async fn on_send(app: &AppState, v: &Visitor, method: &Method, path: &str, res: Response) -> Response {
    static FORK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/api/workspaces/[a-z0-9]{8}/fork$").unwrap());
    if res.status() != StatusCode::CREATED || method != Method::POST || (path != "/api/workspaces" && !FORK.is_match(path)) {
        return res;
    }
    let (parts, body) = res.into_parts();
    let bytes = axum::body::to_bytes(body, 1024 * 1024).await.unwrap_or_default();
    if let Ok(val) = serde_json::from_slice::<Value>(&bytes)
        && let Some(id) = val.get("id").and_then(Value::as_str).filter(|id| is_id(id))
    {
        if let Err(e) = store::record_owner(app, id, v) {
            tracing::error!("recording the owner of {id}: {e}");
        }
        app.hosted().on_created(Req { headers: &parts.headers, visitor: v }, id);
    }
    Response::from_parts(parts, Body::from(bytes))
}

/// The limits routes: the waiting room and GET /api/limits.
pub fn router(_app: &AppState) -> Router<AppState> {
    Router::new().route("/api/workspaces/{id}/queue", get(queue).delete(leave)).route("/api/limits", get(limits))
}

async fn queue(AxState(app): AxState<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    if !is_id(&id) || !app.store.check_token(&id, token_of(&headers)) {
        return message(403, "Only the owner of this workspace can do that.");
    }
    if let Some(q) = slots::queue_info(&app, &id) {
        let mut body = json!({ "running": false, "queued": true });
        if let (Value::Object(b), Ok(Value::Object(extra))) = (&mut body, serde_json::to_value(&q)) {
            b.extend(extra);
        }
        return json_response(200, &body);
    }
    let up = match slots::running_now(&app, true).await {
        Ok(up) => up.contains(&id),
        Err(e) => return crate::error::ApiError::internal(e).into_response(),
    };
    if !up && slots::is_starting(&app, &id) {
        return json_response(200, &json!({ "running": false, "queued": true, "position": 0, "waiting": 0, "etaSeconds": 10 }));
    }
    json_response(200, &json!({ "running": up, "queued": false }))
}

async fn leave(AxState(app): AxState<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    if !is_id(&id) || !app.store.check_token(&id, token_of(&headers)) {
        return message(403, "Only the owner of this workspace can do that.");
    }
    json_response(200, &json!({ "left": slots::leave_queue(&app, &id) }))
}

async fn limits(AxState(app): AxState<AppState>) -> Response {
    let t = &LIMITS.turnstile;
    json_response(
        200,
        &json!({
            "turnstileSiteKey": if t.enabled() { Some(t.site_key.clone()) } else { None },
            "idleMinutes": (slots::idle_limit_ms(&app, true) / 60_000.0 + 0.5).floor(),
            "runningPerVisitor": LIMITS.running_per_visitor,
            "workspacesPerVisitor": LIMITS.workspaces_per_visitor,
        }),
    )
}

/// Background work: the bucket sweep (always), and with workspaces on the slot tick (10 s), CPU sampling,
/// the hourly owner cleanup and the admin endpoint. Spawns its tasks; returns at once.
pub async fn init(app: &AppState) {
    let weak = app.downgrade();
    tokio::spawn(async move {
        let mut t = tokio::time::interval(Duration::from_secs(60));
        t.tick().await;
        loop {
            t.tick().await;
            let Some(app) = weak.upgrade() else { break };
            app.limits.rates.buckets.sweep(crate::config::now_ms());
        }
    });
    if !WS.enabled {
        return;
    }
    let every = |app: &AppState, period: Duration, f: fn(AppState) -> futures::future::BoxFuture<'static, ()>| {
        let weak = app.downgrade();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(period);
            t.tick().await;
            loop {
                t.tick().await;
                let Some(app) = weak.upgrade() else { break };
                f(app).await;
            }
        });
    };
    every(app, Duration::from_secs(10), |app| Box::pin(async move { slots::tick(&app).await }));
    every(app, Duration::from_millis(LIMITS.cpu_sample_ms.max(1000.0) as u64), |app| {
        Box::pin(async move {
            if let Err(e) = abuse::sample(&app).await {
                tracing::error!("{e:#}");
            }
        })
    });
    every(app, Duration::from_secs(3600), |app| {
        Box::pin(async move {
            let _ = store::forget_deleted(&app);
        })
    });
    admin::start_admin_server(app);
}
