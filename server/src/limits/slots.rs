//! Workspace slots, the waiting room, and the idle timeout that shrinks as slots fill up (port of
//! `api/src/limits/slots.ts`). A slot is a running workspace (WS_MAX_RUNNING of them); a start is admitted
//! when a slot is free, the host has WS_MIN_FREE_MB available and nobody waits; otherwise it joins a FIFO
//! queue (WS_QUEUE_MAX places) that the browser polls.
#![allow(unused_variables)]

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;

use super::config::LIMITS;
use super::identity::Visitor;
use crate::state::AppState;
use crate::workspace::config::WS;
use crate::workspace::runtime::RuntimeError;

#[derive(Debug, Clone)]
pub struct Waiter {
    pub id: String,
    pub key: String,
    pub browser: Option<String>,
    pub since: i64,
    pub seen: i64,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StartedBy {
    pub key: String,
    pub browser: Option<String>,
    pub at: i64,
}

/// The slots' bookkeeping (fields beyond these are the group's to add).
#[derive(Default)]
pub struct SlotState {
    pub waiters: Vec<Waiter>,
    /// Workspaces given a slot that are still starting (they count as running): when admitted.
    pub admitted: HashMap<String, i64>,
    pub started_by: HashMap<String, StartedBy>,
    /// When recent slots freed up, to estimate how fast the queue moves.
    pub freed_at: Vec<i64>,
    /// Running workspaces, cached for 2 s.
    pub running_ids: Vec<String>,
    pub running_at: i64,
}

/// Held in `limits::State::slots`. Admission decisions run one at a time (`serial` in the TS): take `serial`.
#[derive(Default)]
pub struct Slots {
    pub state: Mutex<SlotState>,
    pub serial: tokio::sync::Mutex<()>,
}

/// Where a waiting start is in line.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueInfo {
    pub position: usize,
    pub waiting: usize,
    pub eta_seconds: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The answer of [`request_slot`].
#[derive(Debug, Clone)]
pub enum Slot {
    Run,
    Queued(QueueInfo),
}

/// The waiting line is full (`QueueFullError`): a 503.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{0}")]
pub struct QueueFull(pub String);

/// Running workspaces of this install, cached for a couple of seconds (`fresh`: ask Docker now).
pub async fn running_now(app: &AppState, fresh: bool) -> Result<Vec<String>, RuntimeError> {
    todo!("port of limits/slots.ts:runningNow")
}

/// MemAvailable of the host in MiB (infinity when unknown).
pub async fn mem_available_mb() -> f64 {
    todo!("port of limits/slots.ts:memAvailableMb")
}

pub async fn has_room(app: &AppState, fresh: bool) -> Result<bool, RuntimeError> {
    todo!("port of limits/slots.ts:hasRoom")
}

/// Current idle limit (ms), from occupancy and (`with_queue`) the waiting line.
pub fn idle_limit_ms(app: &AppState, with_queue: bool) -> f64 {
    let s = app.limits.slots.state.lock().unwrap_or_else(|e| e.into_inner());
    let occ = (s.running_ids.len() + s.admitted.len()) as f64 / WS.max_running.max(1.0);
    let mut min = LIMITS.idle_minutes;
    if occ >= LIMITS.idle_busy_at {
        min = min.min(LIMITS.idle_busy_minutes);
    }
    if occ >= LIMITS.idle_full_at {
        min = min.min(LIMITS.idle_full_minutes);
    }
    if with_queue && !s.waiters.is_empty() {
        min = min.min(LIMITS.idle_queue_minutes);
    }
    min * 60_000.0
}

/// Workspaces this visitor has running or waiting (other than `except`): (running, queued).
pub async fn visitor_load(app: &AppState, v: &Visitor, except: Option<&str>) -> Result<(Vec<String>, Vec<String>), RuntimeError> {
    todo!("port of limits/slots.ts:visitorLoad")
}

/// Its place in line (and marks it as polled), or None when not waiting.
pub fn queue_info(app: &AppState, id: &str) -> Option<QueueInfo> {
    todo!("port of limits/slots.ts:queueInfo")
}

/// Asks for a slot for workspace `id`: run now, or wait in line.
pub async fn request_slot(app: &AppState, id: &str, v: &Visitor) -> Result<Slot, QueueFull> {
    todo!("port of limits/slots.ts:requestSlot")
}

/// Gate before `runtime::start` (`hooks.canStart`): an admitted workspace passes; any other start needs a
/// free slot and nobody waiting (`RuntimeError::Busy` otherwise).
pub async fn can_start(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    if !WS.enabled {
        return Ok(());
    }
    todo!("port of limits/slots.ts:canStart")
}

/// Given a slot and still starting.
pub fn is_starting(app: &AppState, id: &str) -> bool {
    todo!("port of limits/slots.ts:isStarting")
}

/// Leaves the line; true if it was waiting.
pub fn leave_queue(app: &AppState, id: &str) -> bool {
    todo!("port of limits/slots.ts:leaveQueue")
}

/// A workspace stopped (`onStop`): its slot is free. Spawns the dispatch; returns at once.
pub fn released(app: &AppState, id: &str) {
    if !WS.enabled {
        return;
    }
    todo!("port of limits/slots.ts:released")
}

/// Hands free slots to the front of the line, starting those workspaces.
pub async fn dispatch(app: &AppState) {
    todo!("port of limits/slots.ts:dispatch")
}

/// Every 10 s: stop idle workspaces, free slots for waiters.
pub async fn tick(app: &AppState) {
    todo!("port of limits/slots.ts:tick")
}

/// For the admin endpoint.
pub fn snapshot(app: &AppState) -> serde_json::Value {
    todo!("port of limits/slots.ts:snapshot")
}
