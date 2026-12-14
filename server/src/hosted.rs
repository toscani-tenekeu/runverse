//! Hooks between the hosted plans (`fuel`) and the rest of the API (port of `api/src/hosted.ts`). With
//! hosted plans off (self-hosted installs) every hook keeps the default behaviour: install-wide limits, no
//! metering, no fuel. The fuel group installs its implementation with `AppState::set_hosted` at init.

use axum::http::HeaderMap;
use serde::Serialize;

use crate::limits::identity::Visitor;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSpec {
    pub cpus: f64,
    pub memory_mb: f64,
    pub disk_mb: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSpec {
    pub memory_mb: f64,
    pub disk_mb: f64,
}

/// Limits of a signed-in account: kept and running projects.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountLimits {
    pub kept: f64,
    pub running: f64,
    pub kept_now: f64,
    pub plan: String,
}

/// The fuel tank behind a project or a run is empty (`FuelEmptyError`). `link`: where to sign in, top up
/// or upgrade. Routes answer it with 402 `{ message, limit: 'fuel', link }`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct FuelEmpty {
    pub message: String,
    pub link: String,
}

impl FuelEmpty {
    pub fn new(message: impl Into<String>) -> Self {
        FuelEmpty { message: message.into(), link: "/api/account".into() }
    }

    /// The 402 body.
    pub fn body(&self) -> serde_json::Value {
        serde_json::json!({ "message": self.message, "limit": "fuel", "link": self.link })
    }

    pub fn response(&self) -> axum::response::Response {
        crate::error::json_response(402, &self.body())
    }
}

/// What a hook needs to know about the request it runs for (Fastify's `req` in the TS).
#[derive(Debug, Clone, Copy)]
pub struct Req<'a> {
    pub headers: &'a HeaderMap,
    pub visitor: &'a Visitor,
}

/// The hooks. Every method has the self-hosted default, so `NotHosted` is just `impl Hosted for NotHosted {}`.
/// They are synchronous (the TS ones were; the fuel ledger is SQLite).
pub trait Hosted: Send + Sync + 'static {
    /// Hosted plans are on.
    fn on(&self) -> bool {
        false
    }
    /// Size and disk of a project that belongs to a signed-in account; None: the install's defaults.
    fn project_spec(&self, _ws: &str) -> Option<ProjectSpec> {
        None
    }
    /// The disk quota was set to this size (so it is not set again at every start).
    fn disk_applied(&self, _ws: &str, _mb: f64) {}
    /// Disk quota last applied to the project, if known.
    fn disk_of(&self, _ws: &str) -> Option<f64> {
        None
    }
    /// Memory and disk of each database of a project; None: the install's defaults.
    fn db_spec(&self, _ws: &str) -> Option<DbSpec> {
        None
    }
    /// Idle limit of a project, given the install's current (load-based) one.
    fn idle_ms(&self, _ws: &str, load_ms: f64) -> f64 {
        load_ms
    }
    /// A paid project keeps its slot while others wait in line.
    fn keeps_slot(&self, _ws: &str) -> bool {
        false
    }
    /// Err when the project's tank is empty.
    fn start_gate(&self, _ws: &str) -> Result<(), FuelEmpty> {
        Ok(())
    }
    /// The signed-in KmerHosting account of a request, if any.
    fn account_of(&self, _req: Req<'_>) -> Option<String> {
        None
    }
    /// The account a project belongs to (signed-in owner), if any.
    fn project_account(&self, _ws: &str) -> Option<String> {
        None
    }
    /// Limits of a signed-in account. None when not signed in.
    fn account_limits(&self, _account: &str) -> Option<AccountLimits> {
        None
    }
    /// A new project was made: attach it to the signed-in account.
    fn on_created(&self, _req: Req<'_>, _ws: &str) {}
    /// The owner is opening a project made before signing in: attach it to their account.
    fn adopt(&self, _req: Req<'_>, _ws: &str) {}
    /// Before a snippet run or a one-shot terminal command: Err when the tank is empty.
    fn run_gate(&self, _req: Req<'_>) -> Result<(), FuelEmpty> {
        Ok(())
    }
    /// After a run: CPU time and wall time (ms) as Piston measured them. Errors are logged by the caller.
    fn charge_run(&self, _req: Req<'_>, _cpu_ms: f64, _wall_ms: f64) -> anyhow::Result<()> {
        Ok(())
    }
    /// Bytes a project's preview sent to a visitor.
    fn preview_bytes(&self, _ws: &str, _n: u64) {}
    /// Why a project was last stopped by the plans (empty tank), for the editor.
    fn stopped_for(&self, _ws: &str) -> Option<String> {
        None
    }
}

/// Self-hosted: every default.
pub struct NotHosted;

impl Hosted for NotHosted {}
