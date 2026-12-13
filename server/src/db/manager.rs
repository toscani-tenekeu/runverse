//! Life of the database sidecars (port of `api/src/db/manager.ts`): add, remove, start, stop, status, and
//! the connection files (.runverse/env.sh, .env).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value, json};

use super::clients::{close_clients, ping};
use super::engines::{EngineId, LIMITS, MB, SQLITE_FILE, connection, container_name, def, dotenv_snippet, env_sh, merge_dotenv, network_name};
use super::errors::{DbError, fail};
use super::store::DbRecord;
use super::{disk, docker};
use crate::config::{js_round, now_ms};
use crate::state::AppState;
use crate::workspace::config::WS;

/// 'running' | 'starting' | 'downloading' | 'stopping' | 'removing' | 'stopped' | 'error'.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Running,
    Starting,
    Downloading,
    Stopping,
    Removing,
    Stopped,
    Error,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Running => "running",
            Status::Starting => "starting",
            Status::Downloading => "downloading",
            Status::Stopping => "stopping",
            Status::Removing => "removing",
            Status::Stopped => "stopped",
            Status::Error => "error",
        }
    }
}

/// `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$`.
pub fn is_ws_id(ws: &str) -> bool {
    let b = ws.as_bytes();
    !b.is_empty() && b.len() <= 48 && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
}

/// Server databases that start together with their workspace (`LIMIT_DB_RUNNING_PER_WORKSPACE`, default 2).
static LIMITS_RUNNING: LazyLock<f64> = LazyLock::new(|| env_num_or_zero("LIMIT_DB_RUNNING_PER_WORKSPACE", 2.0));

/// `Number(env) || d`.
fn env_num_or_zero(name: &str, d: f64) -> f64 {
    let n = crate::config::env_number(name, d);
    if n == 0.0 || n.is_nan() { d } else { n }
}

fn log(msg: &str) {
    tracing::info!("[db] {msg}");
}

const ALPHABET: &str = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

fn password() -> String {
    crate::util::random_id(ALPHABET, 24)
}

/// What a sidecar is busy with, shown in the panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Downloading,
    Starting,
    Stopping,
    Removing,
}

impl Phase {
    fn status(self) -> Status {
        match self {
            Phase::Downloading => Status::Downloading,
            Phase::Starting => Status::Starting,
            Phase::Stopping => Status::Stopping,
            Phase::Removing => Status::Removing,
        }
    }
}

/// One lifecycle lane per workspace: the lock, and how many changes hold it or wait for it.
struct Lane {
    lock: Arc<tokio::sync::Mutex<()>>,
    users: usize,
}

/// The manager's in-memory state (held in `db::State`).
#[derive(Default)]
pub struct ManagerState {
    /// One lifecycle change at a time per workspace (tokio's mutex is fair: changes run in order).
    lanes: Mutex<HashMap<String, Lane>>,
    /// What a sidecar is busy with (`<ws>/<engine>`).
    jobs: Mutex<HashMap<String, Phase>>,
    /// The last error of a sidecar (`<ws>/<engine>`).
    failures: Mutex<HashMap<String, String>>,
    /// Workspace networks the API is known to be on.
    joined: Mutex<HashSet<String>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn job_key(ws: &str, e: EngineId) -> String {
    format!("{ws}/{}", e.as_str())
}

fn st(app: &AppState) -> &ManagerState {
    &app.db.manager
}

impl ManagerState {
    fn job(&self, key: &str) -> Option<Phase> {
        lock(&self.jobs).get(key).copied()
    }
    fn set_job(&self, key: &str, p: Phase) {
        lock(&self.jobs).insert(key.to_string(), p);
    }
    fn clear_job(&self, key: &str) {
        lock(&self.jobs).remove(key);
    }
    fn failure(&self, key: &str) -> Option<String> {
        lock(&self.failures).get(key).cloned()
    }
    /// `locks.has(ws)`: a lifecycle change of the workspace is running or waiting.
    fn busy(&self, ws: &str) -> bool {
        lock(&self.lanes).contains_key(ws)
    }
}

/// Leaves a lane when dropped (also when the change is cancelled).
struct LaneUser<'a> {
    state: &'a ManagerState,
    ws: String,
}

impl Drop for LaneUser<'_> {
    fn drop(&mut self) {
        let mut lanes = lock(&self.state.lanes);
        if let Some(l) = lanes.get_mut(&self.ws) {
            l.users -= 1;
            if l.users == 0 {
                lanes.remove(&self.ws);
            }
        }
    }
}

/// `serial(ws, fn)`: runs `f` after the workspace's earlier lifecycle changes (whatever their outcome).
async fn serial<T>(app: &AppState, ws: &str, f: impl std::future::Future<Output = anyhow::Result<T>>) -> anyhow::Result<T> {
    let state = st(app);
    let lane = {
        let mut lanes = lock(&state.lanes);
        let l = lanes.entry(ws.to_string()).or_insert_with(|| Lane { lock: Arc::new(tokio::sync::Mutex::new(())), users: 0 });
        l.users += 1;
        l.lock.clone()
    };
    let _user = LaneUser { state, ws: ws.to_string() };
    let _held = lane.lock().await;
    f.await
}

/// `void serial(ws, () => bringUp(r)).then(after)`: starts a sidecar in the background.
fn spawn_bring_up(app: &AppState, r: DbRecord, write_env_after: bool) {
    let app = app.clone();
    tokio::spawn(async move {
        let ws = r.ws.clone();
        if serial(&app, &ws, bring_up(&app, r)).await.is_ok() && write_env_after {
            let _ = write_env(&app, &ws).await;
        }
    });
}

// ---- network ----

/// The workspace network exists and the API is on it. The network is the workspace's own (bridge rvw<id>,
/// which the host firewall covers, and a fixed subnet): the workspace group creates it and puts the API on
/// it at a fixed address.
pub async fn ensure_network(app: &AppState, ws: &str) -> anyhow::Result<()> {
    let net = network_name(ws);
    if !lock(&st(app).joined).contains(&net) {
        crate::workspace::runtime::workspace_network(app, ws).await?;
        lock(&st(app).joined).insert(net);
    }
    Ok(())
}

/// The workspace group connects and disconnects the API (it also uses the network for previews).
fn leave_network(app: &AppState, ws: &str) {
    lock(&st(app).joined).remove(&network_name(ws));
}

/// Fails with a clear message (409) when the engine is not running; makes sure the API can reach it.
pub async fn reachable(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    if engine == EngineId::Sqlite {
        return Ok(());
    }
    if let Some(job) = st(app).job(&job_key(ws, engine)) {
        return fail(format!("{} is {}. Try again in a moment.", engine.name(), job.status().as_str()), 409);
    }
    let info = docker::inspect(app, &container_name(ws, engine)).await?;
    if !info.is_some_and(|i| i.running()) {
        return fail(format!("{} is stopped. Start it from the Databases panel.", engine.name()), 409);
    }
    if !lock(&st(app).joined).contains(&network_name(ws)) {
        ensure_network(app, ws).await?;
    }
    Ok(())
}

// ---- sidecars ----

/// Memory of a database in bytes: its project's plan (hosted plans) or the install's default. MongoDB needs
/// a little more.
fn memory_of(app: &AppState, ws: &str, e: EngineId) -> f64 {
    let default = def(e).map(|d| d.memory_mb).unwrap_or(LIMITS.memory_mb);
    let plan = app.hosted().db_spec(ws).map(|s| s.memory_mb).filter(|m| *m != 0.0 && !m.is_nan());
    let mb = match plan {
        Some(p) if e == EngineId::Mongo => p.max(default),
        Some(p) => p,
        None => default,
    };
    mb * MB as f64
}

/// A bigger plan gives the database a bigger disk (never a smaller one: the data stays).
async fn grow_disk(app: &AppState, r: &mut DbRecord) -> anyhow::Result<()> {
    let Some(want) = app.hosted().db_spec(&r.ws).map(|s| s.disk_mb).filter(|m| *m != 0.0 && !m.is_nan()) else { return Ok(()) };
    if want <= r.disk_mb as f64 {
        return Ok(());
    }
    disk::grow(app, &container_name(&r.ws, r.engine), want).await?;
    let want = want.round() as i64;
    app.db.store.set_disk_mb(&r.ws, r.engine, want)?;
    r.disk_mb = want;
    Ok(())
}

/// The container spec of a sidecar.
fn spec(app: &AppState, r: &DbRecord) -> anyhow::Result<Value> {
    let d = def(r.engine).ok_or_else(|| anyhow::anyhow!("{} has no container", r.engine.name()))?;
    let name = container_name(&r.ws, r.engine);
    let net = network_name(&r.ws);
    let memory = memory_of(app, &r.ws, r.engine);
    let mut spec = Map::new();
    spec.insert("Image".into(), json!(d.image));
    spec.insert("Hostname".into(), json!(d.host));
    spec.insert("Env".into(), json!(d.env(r)));
    if let Some(cmd) = d.cmd(r) {
        spec.insert("Cmd".into(), json!(cmd));
    }
    spec.insert(
        "Labels".into(),
        json!({ "runverse.db": "1", "runverse.workspace": r.ws, "runverse.engine": r.engine.as_str(), "runverse.ws.instance": WS.instance }),
    );
    spec.insert(
        "HostConfig".into(),
        json!({
            "Memory": memory, "MemorySwap": memory, "NanoCpus": js_round(LIMITS.cpus * 1e9), "PidsLimit": LIMITS.pids,
            "Mounts": [disk::mount_for(&name, d.data)],
            "NetworkMode": net,
            "RestartPolicy": { "Name": "no" }, // started and stopped with the workspace
            "SecurityOpt": ["no-new-privileges:true"],
            "ShmSize": 64 * MB,
            "LogConfig": { "Type": "json-file", "Config": { "max-size": "1m", "max-file": "2" } },
        }),
    );
    // A fixed address too: code in the workspace (gVisor) finds the sidecar through /etc/hosts, not Docker's DNS.
    let mut ipam = Map::new();
    if let Some(ip) = crate::workspace::runtime::service_ip(app, &r.ws, d.host) {
        ipam.insert("IPv4Address".into(), json!(ip));
    }
    let mut endpoints = Map::new();
    endpoints.insert(net, json!({ "Aliases": [d.host], "IPAMConfig": ipam }));
    spec.insert("NetworkingConfig".into(), json!({ "EndpointsConfig": endpoints }));
    Ok(Value::Object(spec))
}

async fn create(app: &AppState, r: &DbRecord) -> anyhow::Result<()> {
    let name = container_name(&r.ws, r.engine);
    disk::ensure(app, &name, r.disk_mb as f64).await?;
    docker::create_container(app, &name, &spec(app, r)?).await
}

/// Downloads the image if needed, creates or starts the sidecar and waits until it answers.
async fn bring_up(app: &AppState, mut r: DbRecord) -> anyhow::Result<()> {
    let e = r.engine;
    let key = job_key(&r.ws, e);
    let name = container_name(&r.ws, e);
    let state = st(app);
    lock(&state.failures).remove(&key);
    let res = bring_up_inner(app, &mut r, &key, &name).await;
    state.clear_job(&key);
    if let Err(err) = &res {
        let msg = err.to_string();
        lock(&state.failures).insert(key, msg.clone());
        log(&format!("{name}: {msg}"));
    }
    res
}

async fn bring_up_inner(app: &AppState, r: &mut DbRecord, key: &str, name: &str) -> anyhow::Result<()> {
    let e = r.engine;
    let d = def(e).ok_or_else(|| anyhow::anyhow!("{} has no container", e.name()))?;
    let state = st(app);
    ensure_network(app, &r.ws).await?;
    if !docker::image_exists(app, &d.image).await? {
        state.set_job(key, Phase::Downloading);
        log(&format!("pulling {}", d.image));
        docker::pull(app, &d.image).await?;
    }
    state.set_job(key, Phase::Starting);
    let existing = docker::inspect(app, name).await?;
    if !existing.as_ref().is_some_and(|c| c.running()) {
        grow_disk(app, r).await?;
    }
    match &existing {
        None => create(app, r).await?,
        Some(c) => {
            disk::ensure(app, name, r.disk_mb as f64).await?;
            let memory = memory_of(app, &r.ws, e);
            if !c.running() && c.memory() != memory {
                docker::update(app, name, &json!({ "Memory": memory, "MemorySwap": memory })).await?;
            }
        }
    }
    docker::start(app, name).await?;
    // Wait until it answers (first start initialises the data folder, which takes a few seconds).
    let until = Instant::now() + Duration::from_secs(120);
    state.clear_job(key);
    while Instant::now() < until {
        if ping(app, &r.ws, e).await {
            log(&format!("{name} is ready"));
            return Ok(());
        }
        let info = docker::inspect(app, name).await?;
        if !info.as_ref().is_some_and(|i| i.running()) {
            let oom = if info.as_ref().is_some_and(|i| i.oom_killed()) { " (out of memory)" } else { "" };
            let logs = docker::logs(app, name).await.unwrap_or_default();
            let lines: Vec<&str> = logs.trim().split('\n').collect();
            let tail = lines[lines.len().saturating_sub(3)..].join(" ");
            return Err(DbError::new(format!("{} stopped while starting{oom}: {tail}", e.name()), 500).into());
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Err(DbError::new(format!("{} did not become ready within 2 minutes.", e.name()), 504).into())
}

/// An empty but valid SQLite file (`PRAGMA user_version = 0; VACUUM`).
fn empty_sqlite() -> anyhow::Result<Vec<u8>> {
    let dir = std::env::temp_dir().join(format!("rv-sqlite-{}", crate::util::random_hex(8)));
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("x.sqlite");
    let res = (|| {
        let db = rusqlite::Connection::open(&path)?;
        db.execute_batch("PRAGMA user_version = 0; VACUUM")?;
        db.close().map_err(|(_, e)| e)?;
        Ok(std::fs::read(&path)?)
    })();
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn no_db(engine: EngineId) -> String {
    format!("This workspace has no {} database.", engine.name())
}

fn record_or_404(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<DbRecord> {
    match app.db.store.record(ws, engine)? {
        Some(r) => Ok(r),
        None => fail(no_db(engine), 404),
    }
}

/// Logs a failed env.sh write (`writeEnv(ws).catch(err => log(...))`).
async fn write_env_logged(app: &AppState, ws: &str) {
    if let Err(e) = write_env(app, ws).await {
        log(&format!("env: {e}"));
    }
}

// ---- public API ----

/// Adds an engine. Server engines start in the background; the panel follows their status.
pub async fn add_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    if app.db.store.record(ws, engine)?.is_some() {
        return fail(format!("{} is already in this workspace.", engine.name()), 409);
    }
    let sqlite = engine == EngineId::Sqlite;
    let disk_mb = app.hosted().db_spec(ws).map(|s| s.disk_mb).unwrap_or(LIMITS.disk_mb);
    let r = DbRecord {
        ws: ws.to_string(),
        engine,
        password: if sqlite { String::new() } else { password() },
        root_password: if sqlite { String::new() } else { password() },
        disk_mb: disk_mb.round() as i64,
        created_at: now_ms(),
    };
    let files = app.db.files();
    if sqlite {
        // An empty but valid SQLite file at /workspace/database/database.sqlite (kept if one is already there).
        if files.read(ws, SQLITE_FILE).await?.is_none_or(|d| d.is_empty()) {
            files.write(ws, SQLITE_FILE, empty_sqlite()?, 0o644).await?;
        }
        app.db.store.add_record(&r)?;
        write_env_logged(app, ws).await;
        return Ok(());
    }
    if !docker::available(app).await {
        return fail("Databases need access to Docker on this server.", 503);
    }
    app.db.store.add_record(&r)?;
    st(app).set_job(&job_key(ws, engine), Phase::Starting);
    spawn_bring_up(app, r, true);
    write_env_logged(app, ws).await;
    Ok(())
}

/// Removes an engine and deletes its data.
pub async fn remove_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    record_or_404(app, ws, engine)?;
    close_clients(app, ws, Some(engine)).await;
    if engine == EngineId::Sqlite {
        app.db.files().remove(ws, SQLITE_FILE).await?;
    } else {
        serial(app, ws, async {
            let key = job_key(ws, engine);
            st(app).set_job(&key, Phase::Removing);
            let name = container_name(ws, engine);
            let res = async {
                docker::remove(app, &name).await?;
                disk::destroy(app, &name).await
            }
            .await;
            st(app).clear_job(&key);
            lock(&st(app).failures).remove(&key);
            res
        })
        .await?;
    }
    app.db.store.remove_record(ws, engine)?;
    write_env_logged(app, ws).await;
    if !app.db.store.records(ws)?.iter().any(|x| x.engine != EngineId::Sqlite) {
        leave_network(app, ws);
    }
    Ok(())
}

/// `list.slice(0, n)` with JavaScript's handling of a negative or fractional `n`.
fn js_slice_len(len: usize, n: f64) -> usize {
    let n = n.trunc();
    if n >= 0.0 { (n as usize).min(len) } else { len.saturating_sub((-n) as usize) }
}

/// The workspace opened: its server databases start with it (`LIMIT_DB_RUNNING_PER_WORKSPACE` at most, the
/// oldest ones; the panel starts others). Safe to call again.
pub async fn start_dbs(app: &AppState, ws: &str) -> anyhow::Result<()> {
    let mut list: Vec<DbRecord> = app.db.store.records(ws)?.into_iter().filter(|r| r.engine != EngineId::Sqlite).collect();
    list.sort_by_key(|r| r.created_at);
    list.truncate(js_slice_len(list.len(), *LIMITS_RUNNING));
    if list.is_empty() {
        return Ok(());
    }
    let jobs = list.into_iter().map(|r| async move {
        serial(app, ws, async {
            let info = docker::inspect(app, &container_name(ws, r.engine)).await?;
            if info.is_some_and(|i| i.running()) {
                return ensure_network(app, ws).await;
            }
            bring_up(app, r).await
        })
        .await
    });
    // `Promise.allSettled`: errors are shown in the panel, not here.
    let _ = futures::future::join_all(jobs).await;
    Ok(())
}

/// The workspace stopped: its sidecars stop too. Data is kept.
pub async fn stop_dbs(app: &AppState, ws: &str) -> anyhow::Result<()> {
    let list: Vec<DbRecord> = app.db.store.records(ws)?.into_iter().filter(|r| r.engine != EngineId::Sqlite).collect();
    close_clients(app, ws, None).await;
    let jobs = list.into_iter().map(|r| async move {
        serial(app, ws, async {
            let name = container_name(ws, r.engine);
            let key = job_key(ws, r.engine);
            st(app).set_job(&key, Phase::Stopping);
            let res = async {
                docker::stop(app, &name, 15).await?;
                disk::release(app, &name).await
            }
            .await;
            st(app).clear_job(&key);
            res
        })
        .await
    });
    let _ = futures::future::join_all(jobs).await;
    leave_network(app, ws);
    Ok(())
}

/// Restarts a server engine (in the background once stopped).
pub async fn restart_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    let r = record_or_404(app, ws, engine)?;
    close_clients(app, ws, Some(engine)).await;
    serial(app, ws, docker::stop(app, &container_name(ws, engine), 15)).await?;
    spawn_bring_up(app, r, false);
    Ok(())
}

/// Starts a server engine in the background.
pub async fn start_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    let r = record_or_404(app, ws, engine)?;
    st(app).set_job(&job_key(ws, engine), Phase::Starting);
    spawn_bring_up(app, r, false);
    Ok(())
}

/// Stops a server engine and releases its disk.
pub async fn stop_engine(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<()> {
    close_clients(app, ws, Some(engine)).await;
    serial(app, ws, async {
        let name = container_name(ws, engine);
        docker::stop(app, &name, 15).await?;
        disk::release(app, &name).await
    })
    .await
}

/// Forgets the in-memory state of a workspace (it was deleted).
pub fn forget(app: &AppState, ws: &str) {
    let state = st(app);
    lock(&state.joined).remove(&network_name(ws));
    for e in super::engines::ENGINES {
        state.clear_job(&job_key(ws, e));
        lock(&state.failures).remove(&job_key(ws, e));
    }
}

/// The panel's status of a server engine, and the error to show with it.
async fn status_of(app: &AppState, ws: &str, e: EngineId) -> anyhow::Result<(Status, Option<docker::ContainerInfo>)> {
    let key = job_key(ws, e);
    let state = st(app);
    let c = docker::inspect(app, &container_name(ws, e)).await?;
    let failed = state.failure(&key).is_some();
    let status = if let Some(job) = state.job(&key) {
        job.status()
    } else {
        match &c {
            None => {
                if failed {
                    Status::Error
                } else {
                    Status::Stopped
                }
            }
            Some(c) if !c.running() => {
                let code = c.exit_code();
                if failed || c.oom_killed() || (code != 0 && code != 143 && code != 137) { Status::Error } else { Status::Stopped }
            }
            Some(_) if state.busy(ws) => Status::Starting,
            Some(_) => {
                if ping(app, ws, e).await {
                    Status::Running
                } else {
                    Status::Starting
                }
            }
        }
    };
    Ok((status, c))
}

/// The body of GET /api/ws/:id/db (without `docker` and `available`): `{engines, dotenv, envSh}`.
pub async fn overview(app: &AppState, ws: &str) -> anyhow::Result<Value> {
    let list = app.db.store.records(ws)?;
    let engines = futures::future::try_join_all(list.iter().map(|r| async move {
        let info = connection(r);
        let mut o = Map::new();
        o.insert("engine".into(), json!(r.engine.as_str()));
        o.insert("name".into(), json!(r.engine.name()));
        if r.engine == EngineId::Sqlite {
            o.insert("status".into(), json!(Status::Running.as_str()));
            o.insert("info".into(), info);
            o.insert("createdAt".into(), json!(r.created_at));
            return anyhow::Ok(Value::Object(o));
        }
        let e = r.engine;
        let (status, c) = status_of(app, ws, e).await?;
        o.insert("status".into(), json!(status.as_str()));
        o.insert("info".into(), info);
        o.insert("createdAt".into(), json!(r.created_at));
        if status == Status::Error {
            let error = st(app).failure(&job_key(ws, e)).unwrap_or_else(|| match &c {
                Some(c) if c.oom_killed() => "Stopped: out of memory.".to_string(),
                Some(c) if !c.error().is_empty() => c.error(),
                Some(c) => format!("Exited with code {}", c.exit_code()),
                None => "Exited with code undefined".to_string(),
            });
            o.insert("error".into(), json!(error));
        }
        o.insert("image".into(), json!(def(e).map(|d| d.image.clone()).unwrap_or_default()));
        o.insert(
            "limits".into(),
            json!({
                "memoryMb": js_round(memory_of(app, ws, e) / MB as f64), "cpus": LIMITS.cpus, "pids": LIMITS.pids,
                "diskMb": r.disk_mb, "diskCapped": disk::mode() == disk::DiskMode::Loop,
            }),
        );
        Ok(Value::Object(o))
    }))
    .await?;
    Ok(json!({ "engines": engines, "dotenv": dotenv_snippet(&list), "envSh": env_sh(&list) }))
}

/// Live use of one sidecar: `{memoryMb, memoryLimitMb, pids, disk}` (nulls when it is stopped).
pub async fn usage(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<Value> {
    let name = container_name(ws, engine);
    let s = docker::stats(app, &name).await?;
    let mut disk_use = Value::Null;
    if let Some(d) = def(engine)
        && let Ok(out) = docker::exec(app, &name, &["df", "-k", d.data], Duration::from_secs(15)).await
        && let Some((used, size)) = disk::usage_from_df(&out)
    {
        disk_use = json!({ "usedMb": used, "sizeMb": size });
    }
    let mb = |b: u64| js_round(b as f64 / MB as f64);
    Ok(json!({
        "memoryMb": s.map(|s| mb(s.0)),
        "memoryLimitMb": s.map(|s| mb(s.1)),
        "pids": s.map(|s| s.2),
        "disk": disk_use,
    }))
}

/// /workspace/.runverse/env.sh for the shell.
pub async fn write_env(app: &AppState, ws: &str) -> anyhow::Result<()> {
    let text = env_sh(&app.db.store.records(ws)?);
    app.db.files().write(ws, ".runverse/env.sh", text.into_bytes(), 0o600).await
}

static ENV_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.][A-Za-z0-9_./-]{0,120}$").expect("path regex"));

/// Puts the connection variables into /workspace/<path> (`.env` in the TS route), keeping everything else.
/// Returns the new content (a JSON string).
pub async fn apply_dotenv(app: &AppState, ws: &str, path: &str) -> anyhow::Result<Value> {
    if !ENV_PATH.is_match(path) || path.contains("..") {
        return fail("Pick a file inside the workspace.", 400);
    }
    let files = app.db.files();
    let current = files.read(ws, path).await?.map(|d| String::from_utf8_lossy(&d).into_owned()).unwrap_or_default();
    let next = merge_dotenv(&current, &app.db.store.records(ws)?);
    files.write(ws, path, next.clone().into_bytes(), 0o644).await?;
    Ok(Value::String(next))
}

/// At startup (a deploy recreates the API container): running sidecars rejoin their workspace networks, so
/// the panel can reach them again. Errors are logged by the caller.
pub async fn reconnect_running(app: &AppState) -> anyhow::Result<()> {
    if !docker::available(app).await {
        return Ok(());
    }
    let running = docker::list(app, &["runverse.db=1".to_string()]).await.unwrap_or_default();
    let mut seen: Vec<String> = Vec::new();
    for c in running.iter().filter(|c| c.state == "running") {
        if let Some(ws) = c.labels.get("runverse.workspace")
            && !seen.contains(ws)
        {
            seen.push(ws.clone());
        }
    }
    let known = app.db.store.all_workspaces()?;
    for ws in seen {
        if !ws.is_empty()
            && known.contains(&ws)
            && let Err(e) = ensure_network(app, &ws).await
        {
            log(&format!("rejoin {ws}: {e}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_slices() {
        assert!(is_ws_id("abc-1_2"));
        assert!(!is_ws_id("-abc"));
        assert!(!is_ws_id(&"a".repeat(49)));
        assert_eq!(js_slice_len(5, 2.0), 2);
        assert_eq!(js_slice_len(5, 2.7), 2);
        assert_eq!(js_slice_len(1, 2.0), 1);
        assert_eq!(js_slice_len(5, -1.0), 4);
        assert_eq!(password().len(), 24);
        assert!(password().chars().all(|c| ALPHABET.contains(c)));
    }

    #[test]
    fn empty_sqlite_is_valid() {
        let data = empty_sqlite().unwrap();
        assert!(data.starts_with(b"SQLite format 3\0"));
    }
}
