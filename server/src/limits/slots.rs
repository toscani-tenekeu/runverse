//! Workspace slots, the waiting room, and the idle timeout that shrinks as slots fill up (port of
//! `api/src/limits/slots.ts`).
//!
//! A slot is a running workspace (WS_MAX_RUNNING of them). A start is admitted when a slot is free, the host
//! has WS_MIN_FREE_MB of memory available, and nobody is waiting already; otherwise it joins a FIFO queue
//! (WS_QUEUE_MAX places). The browser polls its place every few seconds; a place not polled for
//! WS_QUEUE_STALE_SECONDS is dropped. When a slot frees up the head of the queue is started right away,
//! without waiting for its next poll.
//!
//! Idle: a workspace is active while any of these happen (each calls `runtime::touch`): the editor heartbeat,
//! keystrokes in one of its terminals, a file saved / created / moved / deleted from the editor, preview
//! traffic, a start or restart. It is stopped once idle past the current limit: WS_IDLE_MINUTES (30)
//! normally, WS_IDLE_BUSY_MINUTES (10) from WS_IDLE_BUSY_AT occupancy, WS_IDLE_FULL_MINUTES (5) from
//! WS_IDLE_FULL_AT, and WS_IDLE_QUEUE_MINUTES (5) while anyone waits; the longest-idle workspace goes first.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, MutexGuard};

use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};

use super::config::LIMITS;
use super::identity::Visitor;
use super::store::owner_of;
use crate::config::{js_fmt, js_round, now_ms};
use crate::state::AppState;
use crate::workspace::config::WS;
use crate::workspace::runtime::{self, RuntimeError};

#[derive(Debug, Clone)]
pub struct Waiter {
    pub id: String,
    pub key: String,
    pub browser: Option<String>,
    pub since: i64,
    pub seen: i64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StartedBy {
    pub key: String,
    pub browser: Option<String>,
    pub at: i64,
}

/// An admitted start still counts as running for this long (ms) if it never shows up in Docker.
const ADMITTED_MS: i64 = 120_000;
/// The running list is asked from Docker at most this often (ms) unless `fresh`.
const RUNNING_CACHE_MS: i64 = 2000;
/// Recent slot releases kept for the ETA.
const FREED_KEPT: usize = 30;

/// The slots' bookkeeping. Every method is synchronous and pure over the state (time is passed in), so
/// the admission rules can be tested without Docker.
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

fn same_visitor(key: &str, browser: Option<&str>, v: &Visitor) -> bool {
    key == v.key || (v.browser.is_some() && browser == v.browser.as_deref())
}

/// A slot is free and the host has enough memory.
fn room(count: usize, mem_mb: f64) -> bool {
    (count as f64) < WS.max_running && mem_mb >= LIMITS.min_free_mb
}

impl SlotState {
    /// `used()`: forgets admitted starts that are running now or never came up, and counts the slots in use.
    pub fn used(&mut self, ids: &[String], now: i64) -> usize {
        self.admitted.retain(|id, at| !ids.contains(id) && now - *at <= ADMITTED_MS);
        ids.len() + self.admitted.len()
    }

    pub fn admit(&mut self, id: &str, key: &str, browser: Option<&str>, now: i64) {
        self.admitted.insert(id.to_string(), now);
        self.started_by.insert(id.to_string(), StartedBy { key: key.to_string(), browser: browser.map(str::to_string), at: now });
    }

    pub fn position(&self, id: &str) -> Option<usize> {
        self.waiters.iter().position(|w| w.id == id)
    }

    /// Joins the end of the line (Err when it is full).
    pub fn enqueue(&mut self, id: &str, v: &Visitor, now: i64) -> Result<(), QueueFull> {
        if self.waiters.len() as f64 >= LIMITS.queue_max {
            return Err(QueueFull(
                "Runverse is very busy right now: every workspace slot is taken and the waiting line is full. Try again in a few minutes.".into(),
            ));
        }
        self.waiters.push(Waiter { id: id.to_string(), key: v.key.clone(), browser: v.browser.clone(), since: now, seen: now, error: None });
        Ok(())
    }

    pub fn leave(&mut self, id: &str) -> bool {
        match self.position(id) {
            Some(i) => {
                self.waiters.remove(i);
                true
            }
            None => false,
        }
    }

    /// Drops places not polled for WS_QUEUE_STALE_SECONDS.
    pub fn drop_stale(&mut self, now: i64) {
        self.waiters.retain(|w| (now - w.seen) as f64 <= LIMITS.queue_stale_ms);
    }

    /// A workspace stopped: its slot is free.
    pub fn release(&mut self, id: &str, now: i64) {
        self.admitted.remove(id);
        self.started_by.remove(id);
        self.running_ids.retain(|x| x != id);
        self.freed_at.push(now);
        if self.freed_at.len() > FREED_KEPT {
            let extra = self.freed_at.len() - FREED_KEPT;
            self.freed_at.drain(..extra);
        }
    }

    /// Estimated seconds until the place `position` gets a slot: running workspaces stop once idle for the
    /// queue limit, so the earliest possible stops are known; how fast slots actually freed up lately is the
    /// other bound. `last` gives a workspace's last activity.
    pub fn eta(&self, position: usize, now: i64, last: impl Fn(&str) -> Option<i64>) -> i64 {
        let now_f = now as f64;
        let limit = LIMITS.idle_queue_minutes * 60_000.0;
        let mut deadlines: Vec<f64> = self.running_ids.iter().map(|id| now_f.max(last(id).map_or(now_f, |t| t as f64) + limit)).collect();
        deadlines.sort_by(f64::total_cmp);
        let by_idle = if position >= 1 && deadlines.len() >= position { (deadlines[position - 1] - now_f) / 1000.0 } else { limit / 1000.0 };
        let recent: Vec<i64> = self.freed_at.iter().copied().filter(|t| now - t < 30 * 60_000).collect();
        let by_rate = if recent.len() >= 2 { position as f64 * ((now - recent[0]) as f64 / recent.len() as f64) / 1000.0 } else { 0.0 };
        (js_round(by_idle.max(by_rate) + 10.0)).max(10.0) as i64
    }
}

/// Held in `limits::State::slots`. Admission decisions run one at a time (`serial` in the TS): take `serial`.
#[derive(Default)]
pub struct Slots {
    pub state: Mutex<SlotState>,
    pub serial: tokio::sync::Mutex<()>,
    /// One Docker refresh of the running list at a time (the TS shared one `refreshing` promise).
    refresh: tokio::sync::Mutex<()>,
}

impl Slots {
    pub fn lock(&self) -> MutexGuard<'_, SlotState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn st(app: &AppState) -> MutexGuard<'_, SlotState> {
    app.limits.slots.lock()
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

/// Why [`request_slot`] failed: the line is full (503), or Docker could not be asked (the root 502).
#[derive(Debug, Clone, thiserror::Error)]
pub enum SlotError {
    #[error(transparent)]
    QueueFull(#[from] QueueFull),
    #[error(transparent)]
    Runtime(#[from] RuntimeError),
}

/// Running workspaces of this install, cached for a couple of seconds (`fresh`: ask Docker now).
/// Concurrent refreshes share one Docker call.
pub async fn running_now(app: &AppState, fresh: bool) -> Result<Vec<String>, RuntimeError> {
    let asked = now_ms();
    {
        let s = st(app);
        if !fresh && asked - s.running_at < RUNNING_CACHE_MS {
            return Ok(s.running_ids.clone());
        }
    }
    let _one = app.limits.slots.refresh.lock().await;
    {
        // A refresh that finished while we waited answers for us too.
        let s = st(app);
        if s.running_at >= asked {
            return Ok(s.running_ids.clone());
        }
    }
    let ids = runtime::running(app).await?;
    let mut s = st(app);
    s.running_ids = ids.clone();
    s.running_at = now_ms();
    Ok(ids)
}

/// `MemAvailable:` of /proc/meminfo in MiB (infinity when unknown).
pub fn parse_mem_available(text: &str) -> f64 {
    static MEM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"MemAvailable:\s+(\d+) kB").unwrap());
    MEM.captures(text).and_then(|c| c[1].parse::<f64>().ok()).map_or(f64::INFINITY, |kb| (kb / 1024.0).floor())
}

/// MemAvailable of the host in MiB (infinity when unknown). The API container sees the host's
/// /proc/meminfo (no lxcfs), which is what we want.
pub async fn mem_available_mb() -> f64 {
    let text = tokio::fs::read_to_string("/proc/meminfo").await.unwrap_or_default();
    parse_mem_available(&text)
}

async fn used(app: &AppState, fresh: bool) -> Result<usize, RuntimeError> {
    let ids = running_now(app, fresh).await?;
    Ok(st(app).used(&ids, now_ms()))
}

pub async fn has_room(app: &AppState, fresh: bool) -> Result<bool, RuntimeError> {
    let count = used(app, fresh).await?;
    Ok(room(count, mem_available_mb().await))
}

/// Current idle limit (ms), from occupancy and (`with_queue`) the waiting line.
pub fn idle_limit_ms(app: &AppState, with_queue: bool) -> f64 {
    let s = st(app);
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
    let ids = running_now(app, false).await?;
    let mut mine = Vec::new();
    for id in ids.iter().filter(|id| Some(id.as_str()) != except) {
        let by = st(app).started_by.get(id).map(|b| (b.key.clone(), b.browser.clone()));
        let by = by.or_else(|| owner_of(app, id).map(|o| (o.ip_key, o.browser)));
        if by.is_some_and(|(key, browser)| same_visitor(&key, browser.as_deref(), v)) {
            mine.push(id.clone());
        }
    }
    let queued = st(app)
        .waiters
        .iter()
        .filter(|w| Some(w.id.as_str()) != except && same_visitor(&w.key, w.browser.as_deref(), v))
        .map(|w| w.id.clone())
        .collect();
    Ok((mine, queued))
}

/// Its place in line (and marks it as polled), or None when not waiting.
pub fn queue_info(app: &AppState, id: &str) -> Option<QueueInfo> {
    let now = now_ms();
    let (position, waiting, error, snapshot) = {
        let mut s = st(app);
        let i = s.position(id)?;
        s.waiters[i].seen = now;
        let snapshot = SlotState { running_ids: s.running_ids.clone(), freed_at: s.freed_at.clone(), ..Default::default() };
        (i + 1, s.waiters.len(), s.waiters[i].error.clone(), snapshot)
    };
    // The slot state is not held while the runtime's activity map is read.
    let eta_seconds = snapshot.eta(position, now, |w| runtime::last_activity(app, w));
    Some(QueueInfo { position, waiting, eta_seconds, error })
}

/// Asks for a slot for workspace `id`. `Run`: go ahead and start it (a slot is held for it). `Queued`: it
/// waits in line (or keeps its place); the slot comes by itself, the browser just polls.
pub async fn request_slot(app: &AppState, id: &str, v: &Visitor) -> Result<Slot, SlotError> {
    let _serial = app.limits.slots.serial.lock().await;
    let ids = running_now(app, false).await?;
    let (in_line, anyone_waiting) = {
        let s = st(app);
        if ids.iter().any(|x| x == id) || s.admitted.contains_key(id) {
            return Ok(Slot::Run);
        }
        (s.position(id).is_some(), !s.waiters.is_empty())
    };
    if !in_line && !anyone_waiting && has_room(app, true).await? {
        st(app).admit(id, &v.key, v.browser.as_deref(), now_ms());
        return Ok(Slot::Run);
    }
    if !in_line {
        st(app).enqueue(id, v, now_ms())?;
    }
    dispatch_now(app).await; // we hold the lock: hand out any free slot right away
    if st(app).admitted.contains_key(id) {
        return Ok(Slot::Run);
    }
    Ok(queue_info(app, id).map_or(Slot::Run, Slot::Queued))
}

/// Gate before `runtime::start` (`hooks.canStart`): an admitted workspace passes; any other start needs a
/// free slot and nobody waiting (`RuntimeError::Busy` otherwise).
pub async fn can_start(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    if !WS.enabled {
        return Ok(());
    }
    let _serial = app.limits.slots.serial.lock().await;
    if st(app).admitted.contains_key(id) {
        return Ok(());
    }
    let ids = running_now(app, true).await?;
    if ids.iter().any(|x| x == id) {
        return Ok(());
    }
    if st(app).waiters.is_empty() && has_room(app, true).await? {
        st(app).admitted.insert(id.to_string(), now_ms());
        return Ok(());
    }
    Err(RuntimeError::Busy(format!("All {} workspace slots are taken. Start it again to wait in line.", js_fmt(WS.max_running))))
}

/// Given a slot and still starting.
pub fn is_starting(app: &AppState, id: &str) -> bool {
    st(app).admitted.contains_key(id)
}

/// Leaves the line; true if it was waiting.
pub fn leave_queue(app: &AppState, id: &str) -> bool {
    st(app).leave(id)
}

/// A workspace stopped (`onStop`): its slot is free. Spawns the dispatch; returns at once.
pub fn released(app: &AppState, id: &str) {
    if !WS.enabled {
        return;
    }
    st(app).release(id, now_ms());
    let app = app.clone();
    tokio::spawn(async move { dispatch(&app).await });
}

/// Hands free slots to the front of the line, starting those workspaces.
pub async fn dispatch(app: &AppState) {
    let _serial = app.limits.slots.serial.lock().await;
    dispatch_now(app).await;
}

/// The dispatch, with `serial` held by the caller.
async fn dispatch_now(app: &AppState) {
    st(app).drop_stale(now_ms());
    loop {
        if st(app).waiters.is_empty() {
            break;
        }
        match has_room(app, true).await {
            Ok(true) => {}
            Ok(false) => break,
            Err(e) => {
                tracing::error!("[limits] dispatch: {e}");
                break;
            }
        }
        let w = {
            let mut s = st(app);
            if s.waiters.is_empty() {
                break;
            }
            let w = s.waiters.remove(0);
            s.admit(&w.id, &w.key, w.browser.as_deref(), now_ms());
            w
        };
        // The start runs on its own (its gate waits for `serial`, which we hold).
        let app = app.clone();
        tokio::spawn(async move {
            if let Err(e) = runtime::start(&app, &w.id).await {
                let mut s = st(&app);
                s.admitted.remove(&w.id);
                s.started_by.remove(&w.id);
                // Lost a race for the last slot: back to the front of the line. Any other error is shown to the visitor.
                if matches!(e, RuntimeError::Busy(_)) {
                    s.waiters.insert(0, Waiter { seen: now_ms(), ..w });
                } else {
                    drop(s);
                    tracing::error!("[limits] queued start of {} failed: {e}", w.id);
                }
            }
        });
    }
}

/// Every 10 s: stop workspaces idle past the current limit (longest idle first), and while someone is
/// waiting free one more slot from the longest-idle workspace idle at least WS_IDLE_QUEUE_MINUTES.
pub async fn tick(app: &AppState) {
    if let Err(e) = tick_now(app).await {
        tracing::error!("{e}");
    }
}

async fn tick_now(app: &AppState) -> Result<(), RuntimeError> {
    let ids = running_now(app, true).await?;
    let now = now_ms();
    let mut idle: Vec<(String, i64)> = {
        let s = st(app);
        ids.iter().filter(|id| !s.admitted.contains_key(*id)).cloned().collect::<Vec<_>>()
    }
    .into_iter()
    .map(|id| {
        let ms = now - runtime::last_activity(app, &id).unwrap_or(now);
        (id, ms)
    })
    .collect();
    idle.sort_by_key(|b| std::cmp::Reverse(b.1));
    let load = idle_limit_ms(app, false);
    let mut gone = HashSet::new();
    for (id, idle_ms) in &idle {
        // Hosted plans: each project sleeps after its own plan's delay (paid plans ignore the load).
        let limit = app.hosted().idle_ms(id, load);
        if *idle_ms as f64 <= limit {
            continue;
        }
        tracing::info!("workspace {id} idle {} min (limit {} min), stopping", js_fmt(js_round(*idle_ms as f64 / 60_000.0)), js_fmt(limit / 60_000.0));
        if let Err(e) = runtime::stop(app, id).await {
            tracing::error!("{e}");
        }
        gone.insert(id.clone());
    }
    // People waiting and still no room: the longest-idle workspaces past the queue limit give up their slots, one per waiter.
    let count = used(app, true).await? as f64;
    let low_memory = mem_available_mb().await < LIMITS.min_free_mb;
    let waiting = st(app).waiters.len() as f64;
    let mut short = if low_memory { waiting } else { waiting.min(count + waiting - WS.max_running) };
    for (id, idle_ms) in &idle {
        if gone.contains(id) || app.hosted().keeps_slot(id) {
            continue;
        }
        if short <= 0.0 || *idle_ms as f64 <= LIMITS.idle_queue_minutes * 60_000.0 {
            break;
        }
        tracing::info!("workspace {id} idle {} min while {} wait, stopping", js_fmt(js_round(*idle_ms as f64 / 60_000.0)), st(app).waiters.len());
        if let Err(e) = runtime::stop(app, id).await {
            tracing::error!("{e}");
        }
        short -= 1.0;
    }
    dispatch(app).await;
    Ok(())
}

/// For the admin endpoint: `{slots, running, starting, waiting: [{id, key, waitedSeconds}], idleLimitMinutes, startedBy}`.
pub fn snapshot(app: &AppState) -> Value {
    let idle = idle_limit_ms(app, true);
    let now = now_ms();
    let s = st(app);
    let waiting: Vec<Value> =
        s.waiters.iter().map(|w| json!({ "id": w.id, "key": w.key, "waitedSeconds": js_round((now - w.since) as f64 / 1000.0) })).collect();
    let mut by: Vec<(&String, &StartedBy)> = s.started_by.iter().collect();
    by.sort_by_key(|(_, b)| b.at); // the TS Map kept insertion (start) order
    let started_by: serde_json::Map<String, Value> = by.into_iter().map(|(id, b)| (id.clone(), json!(b))).collect();
    json!({
        "slots": WS.max_running,
        "running": s.running_ids.len(),
        "starting": s.admitted.len(),
        "waiting": waiting,
        "idleLimitMinutes": idle / 60_000.0,
        "startedBy": started_by,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(key: &str, browser: Option<&str>) -> Visitor {
        Visitor { ip: key.to_string(), key: key.to_string(), browser: browser.map(str::to_string) }
    }

    #[test]
    fn queue_is_fifo_and_leaving_shifts_places() {
        let mut s = SlotState::default();
        for (i, id) in ["aaaaaaaa", "bbbbbbbb", "cccccccc"].iter().enumerate() {
            s.enqueue(id, &v("1.2.3.4", None), 1000 + i as i64).unwrap();
        }
        assert_eq!(s.position("aaaaaaaa"), Some(0));
        assert_eq!(s.position("cccccccc"), Some(2));
        assert!(s.leave("bbbbbbbb"));
        assert!(!s.leave("bbbbbbbb"));
        assert_eq!(s.position("cccccccc"), Some(1));
        assert_eq!(s.waiters.iter().map(|w| w.id.as_str()).collect::<Vec<_>>(), ["aaaaaaaa", "cccccccc"]);
    }

    #[test]
    fn queue_full() {
        let mut s = SlotState::default();
        for i in 0..LIMITS.queue_max as usize {
            s.enqueue(&format!("w{i:07}"), &v("k", None), 0).unwrap();
        }
        let e = s.enqueue("zzzzzzzz", &v("k", None), 0).unwrap_err();
        assert!(e.0.starts_with("Runverse is very busy right now"));
    }

    #[test]
    fn stale_places_are_dropped() {
        let mut s = SlotState::default();
        s.enqueue("aaaaaaaa", &v("k", None), 0).unwrap();
        s.enqueue("bbbbbbbb", &v("k", None), 40_000).unwrap();
        s.drop_stale(45_000);
        assert_eq!(s.waiters.len(), 2); // exactly the stale limit still counts
        s.drop_stale(45_001);
        assert_eq!(s.waiters.iter().map(|w| w.id.as_str()).collect::<Vec<_>>(), ["bbbbbbbb"]);
    }

    #[test]
    fn slot_accounting() {
        let mut s = SlotState::default();
        s.admit("aaaaaaaa", "k", None, 0);
        s.admit("bbbbbbbb", "k", Some("br"), 0);
        // One admitted start now shows up in Docker: counted once.
        let ids = vec!["aaaaaaaa".to_string(), "cccccccc".to_string()];
        assert_eq!(s.used(&ids, 1000), 3);
        assert!(!s.admitted.contains_key("aaaaaaaa"));
        assert!(s.started_by.contains_key("aaaaaaaa"));
        // An admitted start that never came up stops counting after two minutes.
        assert_eq!(s.used(&ids, 120_000), 3);
        assert_eq!(s.used(&ids, 120_001), 2);
        // Releasing frees everything about it.
        s.running_ids = ids.clone();
        s.release("aaaaaaaa", 5);
        assert!(!s.started_by.contains_key("aaaaaaaa"));
        assert_eq!(s.running_ids, ["cccccccc"]);
        assert_eq!(s.freed_at, [5]);
        for i in 0..40 {
            s.release("x", i);
        }
        assert_eq!(s.freed_at.len(), 30);
        assert_eq!(s.freed_at[0], 10);
    }

    #[test]
    fn room_needs_a_slot_and_memory() {
        assert!(room(0, f64::INFINITY));
        assert!(!room(WS.max_running as usize, f64::INFINITY));
        assert!(!room(0, LIMITS.min_free_mb - 1.0));
        assert!(room(0, LIMITS.min_free_mb));
    }

    #[test]
    fn same_visitor_by_key_or_browser() {
        assert!(same_visitor("1.2.3.4", None, &v("1.2.3.4", None)));
        assert!(same_visitor("5.6.7.8", Some("b1"), &v("1.2.3.4", Some("b1"))));
        assert!(!same_visitor("5.6.7.8", None, &v("1.2.3.4", None)));
        // No browser id on the visitor: a missing browser on the other side is no match.
        assert!(!same_visitor("5.6.7.8", None, &v("1.2.3.4", None)));
        assert!(!same_visitor("5.6.7.8", Some("b2"), &v("1.2.3.4", Some("b1"))));
    }

    #[test]
    fn eta_from_idle_deadlines_and_release_rate() {
        let limit = (LIMITS.idle_queue_minutes * 60_000.0) as i64;
        let now = 10_000_000;
        let mut s = SlotState { running_ids: vec!["a".into(), "b".into()], ..Default::default() };
        // "a" idle for the whole limit already (deadline now), "b" active right now (deadline in `limit`).
        let last = |id: &str| Some(if id == "a" { now - limit } else { now });
        assert_eq!(s.eta(1, now, last), 10);
        assert_eq!(s.eta(2, now, last), limit / 1000 + 10);
        // Further back than there are running workspaces: one full limit.
        assert_eq!(s.eta(3, now, last), limit / 1000 + 10);
        // Slots freed every 100 s lately: place 4 waits ~4 × 100 s... (4 releases over 400 s → 100 s each).
        s.freed_at = vec![now - 400_000, now - 300_000, now - 200_000, now - 100_000];
        assert_eq!(s.eta(4, now, last), 410);
        // Releases older than 30 min are ignored.
        s.freed_at = vec![now - 31 * 60_000, now - 1000];
        assert_eq!(s.eta(1, now, last), 10);
    }

    #[test]
    fn mem_available() {
        assert_eq!(parse_mem_available("MemTotal: 1 kB\nMemAvailable:    2048000 kB\n"), 2000.0);
        assert_eq!(parse_mem_available(""), f64::INFINITY);
    }

    fn app() -> AppState {
        let dir = std::env::temp_dir().join(format!("rv-slots-{}", crate::util::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        AppState::new(crate::config::Config::for_tests(dir)).unwrap()
    }

    #[tokio::test]
    async fn queue_info_and_snapshot() {
        let app = app();
        {
            let mut s = app.limits.slots.lock();
            s.running_at = now_ms() + 60_000; // keep the cache: no Docker in tests
            s.enqueue("aaaaaaaa", &v("1.1.1.1", Some("b1")), now_ms() - 3000).unwrap();
            s.enqueue("bbbbbbbb", &v("2.2.2.2", None), now_ms()).unwrap();
            s.admit("cccccccc", "1.1.1.1", None, 1);
        }
        let q = queue_info(&app, "bbbbbbbb").unwrap();
        assert_eq!((q.position, q.waiting), (2, 2));
        assert!(queue_info(&app, "zzzzzzzz").is_none());
        assert!(is_starting(&app, "cccccccc"));
        let (running, queued) = visitor_load(&app, &v("9.9.9.9", Some("b1")), Some("bbbbbbbb")).await.unwrap();
        assert!(running.is_empty());
        assert_eq!(queued, ["aaaaaaaa"]);
        let snap = snapshot(&app);
        assert_eq!(snap["starting"], 1);
        assert_eq!(snap["waiting"][0]["id"], "aaaaaaaa");
        assert_eq!(snap["waiting"][0]["waitedSeconds"], 3.0);
        assert_eq!(snap["startedBy"]["cccccccc"]["key"], "1.1.1.1");
        assert_eq!(snap["idleLimitMinutes"], LIMITS.idle_queue_minutes.min(LIMITS.idle_minutes));
        assert!(leave_queue(&app, "aaaaaaaa"));
        assert_eq!(queue_info(&app, "bbbbbbbb").unwrap().position, 1);
    }

    #[test]
    fn queue_info_json_shape() {
        let q = QueueInfo { position: 1, waiting: 2, eta_seconds: 30, error: None };
        assert_eq!(serde_json::to_string(&q).unwrap(), r#"{"position":1,"waiting":2,"etaSeconds":30}"#);
    }
}
