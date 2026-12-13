//! Port of api/src/fuel/index.ts: hosted plans under /api/account and /api/fuel (KmerHosting sign-in, the
//! account page, plans, top-ups, metering and the limits each plan gives). When they are off (the
//! default), no route is registered, no table is made and `app.hosted()` keeps the self-hosted defaults.
#![allow(unused_variables)]

pub mod config;
pub mod kmerhosting;
pub mod layout;
pub mod ledger;
pub mod meter;
pub mod page;
pub mod plans;
pub mod session;
pub mod topup;

use std::sync::Arc;

use axum::Router;
use axum::extract::State as AxState;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};

use crate::config::Config;
use crate::error::json_response;
use crate::ratelimit::{Hit, MINUTE, Responder, rate_limit_with};
use crate::state::AppState;
use crate::store::Store;

/// Piston's memory limit per run (MEMORY_LIMIT_BYTES in docker-compose.yml): reserved while a run lasts.
pub const RUN_MEMORY_MB: f64 = 512.0;
/// A project needs at least this much fuel to start.
pub const START_MIN_MILLI: i64 = ledger::MILLI;
pub const SWEEP_MS: u64 = 2 * 60_000;
pub const PLAN_SWEEP_MS: u64 = 10 * 60_000;

/// The fuel group's state: `None` fields while hosted plans are off.
pub struct State {
    pub config: Option<config::FuelConfig>,
    pub ledger: Option<ledger::Ledger>,
}

impl State {
    /// Reads FUEL_* (logging "hosted plans stay off: ..." on a bad setting) and opens the ledger when on.
    pub fn new(_config: &Config, store: &Store) -> anyhow::Result<Self> {
        let fuel = match config::from_env() {
            Ok(c) => c,
            Err(e) => {
                tracing::error!("hosted plans stay off: {e}");
                None
            }
        };
        let ledger = match &fuel {
            Some(_) => Some(ledger::Ledger::open(store)?),
            None => None,
        };
        Ok(State { config: fuel, ledger })
    }

    pub fn enabled(&self) -> bool {
        self.config.is_some()
    }
}

/// A refusal or an error: a page for someone's browser, JSON for the editor and other programs.
pub fn refuse(headers: &HeaderMap, status: StatusCode, message: &str) -> Response {
    let html = headers
        .get(axum::http::header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.contains("text/html"));
    if html {
        todo!("port of api/src/fuel/index.ts:html (refusal page)")
    }
    json_response(status.as_u16(), &serde_json::json!({ "message": message }))
}

/// 429 in the fuel scope: through the scope's error handler (HTML for browsers, the usual JSON otherwise).
fn limited() -> Responder {
    Arc::new(|headers: &HeaderMap, hit: &Hit| {
        let html = headers.get("accept").and_then(|v| v.to_str().ok()).is_some_and(|a| a.contains("text/html"));
        if html {
            refuse(headers, StatusCode::TOO_MANY_REQUESTS, hit.body()["message"].as_str().unwrap_or(""))
        } else {
            json_response(429, &hit.body())
        }
    })
}

/// `limit(max)`: max requests per minute per address.
fn limit(max: f64) -> crate::ratelimit::RateLimitLayer {
    rate_limit_with(max, MINUTE, limited())
}

/// The fuel routes; an empty router while hosted plans are off.
pub fn router(app: &AppState) -> Router<AppState> {
    if !app.fuel.enabled() {
        return Router::new();
    }
    Router::new()
        .route("/api/account", get(account_page).route_layer(limit(30.0)))
        .route("/api/fuel", get(fuel_redirect).route_layer(limit(30.0)))
        .route("/api/account/me", get(me).route_layer(limit(60.0)))
        .route("/api/account/projects", get(projects).route_layer(limit(30.0)))
        .route("/api/fuel/login", get(login).route_layer(limit(10.0)))
        .route("/api/account/login", get(account_login))
        .route("/api/fuel/callback", get(callback).route_layer(limit(10.0)))
        .route("/api/fuel/logout", post(logout).route_layer(limit(10.0)))
        .route("/api/account/logout", post(logout).route_layer(limit(10.0)))
        .route("/api/fuel/topups", post(buy_topup).route_layer(limit(5.0)))
        .route("/api/account/plan", post(choose_plan).route_layer(limit(10.0)))
        .route("/api/account/renew", post(renew).route_layer(limit(10.0)))
        .route("/api/account/projects/{id}/size", post(set_size).route_layer(limit(20.0)))
}

/// Installs the hosted hooks (`app.set_hosted`) and starts the order sweep, meter and plan timers.
/// Does nothing while hosted plans are off.
pub fn init(app: &AppState) {
    if !app.fuel.enabled() {
        return;
    }
    todo!("port of api/src/fuel/index.ts:registerFuel (hosted hooks and timers)")
}

async fn account_page(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:GET /api/account")
}
async fn fuel_redirect() -> Response {
    todo!("port of api/src/fuel/index.ts:GET /api/fuel (303 to /api/account)")
}
async fn me(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:GET /api/account/me")
}
async fn projects(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:GET /api/account/projects")
}
async fn login(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:GET /api/fuel/login")
}
async fn account_login() -> Response {
    todo!("port of api/src/fuel/index.ts:GET /api/account/login (302 to /api/fuel/login)")
}
async fn callback(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:GET /api/fuel/callback")
}
async fn logout(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:POST /api/fuel/logout")
}
async fn buy_topup(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:POST /api/fuel/topups")
}
async fn choose_plan(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:POST /api/account/plan")
}
async fn renew(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:POST /api/account/renew")
}
async fn set_size(AxState(app): AxState<AppState>, headers: HeaderMap) -> Response {
    todo!("port of api/src/fuel/index.ts:POST /api/account/projects/:id/size")
}
