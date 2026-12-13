//! Sustained full CPU (crypto mining, a runaway loop) and disk throttling (port of `api/src/limits/abuse.ts`).
#![allow(unused_variables)]

use std::collections::HashMap;
use std::sync::Mutex;

use super::config::LIMITS;
use super::store::last_flag_of;
use crate::config::now_ms;
use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sample {
    pub cpu_ns: f64,
    pub at: i64,
    pub cpu: f64,
    pub mem_mb: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Heat {
    pub hot_since: Option<i64>,
    pub throttled_at: Option<i64>,
}

/// Held in `limits::State::abuse`.
#[derive(Default)]
pub struct AbuseState {
    pub samples: Mutex<HashMap<String, Sample>>,
    pub heat: Mutex<HashMap<String, Heat>>,
    /// The block device behind /ws, once found (None inside: not found).
    pub device: Mutex<Option<Option<String>>>,
}

pub fn usage_of(app: &AppState, id: &str) -> Option<Sample> {
    app.limits.abuse.samples.lock().unwrap_or_else(|e| e.into_inner()).get(id).copied()
}

pub fn heat_of(app: &AppState, id: &str) -> Option<Heat> {
    app.limits.abuse.heat.lock().unwrap_or_else(|e| e.into_inner()).get(id).copied()
}

/// Every ABUSE_CPU_SAMPLE_SECONDS: reads the CPU time of each running workspace; throttles, then stops and flags.
pub async fn sample(app: &AppState) -> anyhow::Result<()> {
    todo!("port of limits/abuse.ts:sample")
}

/// Flags a workspace (and bans its visitor after repeated flags).
pub async fn flag(app: &AppState, id: &str, reason: &str) -> anyhow::Result<()> {
    todo!("port of limits/abuse.ts:flag")
}

/// A flagged workspace waits out its cooldown before it can start again: the message to show, or None.
pub fn cooldown(app: &AppState, id: &str) -> Option<String> {
    let f = last_flag_of(app, id)?;
    let left = f.created_at as f64 + LIMITS.flag_cooldown_ms - now_ms() as f64;
    if left <= 0.0 {
        return None;
    }
    Some(format!(
        "This workspace was stopped for using all of its CPU for a long time ({}). It can start again in {} min.",
        f.reason,
        (left / 60_000.0).ceil()
    ))
}

/// After each start (`hooks.afterStart`): the normal CPU quota (undoes a throttle) and the disk write caps.
pub async fn after_start(app: &AppState, id: &str) -> anyhow::Result<()> {
    todo!("port of limits/abuse.ts:afterStart")
}
