//! The workspace runtime (port of `api/src/workspace/runtime.ts`): containers, networks, quotas, the idle
//! reaper and the startup sweep.
//!
//! The TS wired the other groups in with hooks (`hooks.idleLimitMs`, `hooks.canStart`, `hooks.afterStart`,
//! `onStop`, `onStart`). Here they are direct calls, made by this module:
//! - idle limit: `crate::limits::idle_limit_ms(app, Some(id))`;
//! - before a start: `app.hosted().start_gate(id)?`, then `crate::limits::slots::can_start(app, id).await?`;
//! - after a start: `crate::limits::abuse::after_start(app, id).await` (errors logged);
//! - just started (not already running): `super::devserver::on_start(app, id, template)`;
//! - stopped or destroyed: `super::terminal::drop_sessions(app, id)` and `crate::limits::slots::released(app, id)`;
//! - databases: `crate::db::{start_dbs, stop_dbs, delete_dbs, sweep_dbs}`, files via `app.db.set_workspace_files`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use regex::Regex;
use rusqlite::OptionalExtension;
use serde::Serialize;
use serde_json::{Map, Value, json};

use super::config::{NET_COUNT, SERVICES, WS, bridge_name, container_name, network_name, owned, preview_origins, preview_url, subnet};
use super::docker::{DEFAULT_TIMEOUT, Docker, DockerError, filters};
use crate::config::{js_fmt, js_round, now_ms};
use crate::error::js_numbers;
use crate::hosted::{FuelEmpty, ProjectSpec};
use crate::state::AppState;

/// A row of the `workspaces` table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkspaceRow {
    pub id: String,
    pub template: String,
    /// The workspace's /28 (see `config::subnet`).
    pub net: u32,
}

/// Why a runtime operation failed. Routes answer: `Busy` 503 `{ message, busy: true }`, `FuelEmpty` 402,
/// anything else 502 (the root error handler). Clone, so concurrent starts can share one outcome.
#[derive(Debug, Clone, thiserror::Error)]
pub enum RuntimeError {
    /// All slots are in use (`BusyError`).
    #[error("{0}")]
    Busy(String),
    #[error(transparent)]
    FuelEmpty(#[from] FuelEmpty),
    #[error(transparent)]
    Docker(#[from] DockerError),
    #[error("{0:#}")]
    Other(Arc<anyhow::Error>),
}

impl From<anyhow::Error> for RuntimeError {
    fn from(e: anyhow::Error) -> Self {
        RuntimeError::Other(Arc::new(e))
    }
}

impl RuntimeError {
    pub fn other(message: impl std::fmt::Display) -> Self {
        RuntimeError::Other(Arc::new(anyhow::anyhow!("{message}")))
    }
}

/// In-memory bookkeeping of the runtime (fields beyond these are the group's to add).
#[derive(Default)]
pub struct RuntimeState {
    /// Last activity of each workspace (ms): a workspace nobody used for the idle limit is stopped.
    pub last_active: Mutex<HashMap<String, i64>>,
    /// Starts in progress: concurrent starts of one workspace share one outcome.
    starting: Mutex<HashMap<String, SharedStart>>,
    /// The reaper is running (a slow pass is not started again on top of itself).
    reaping: AtomicBool,
}

type SharedStart = Shared<BoxFuture<'static, Result<(), RuntimeError>>>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// `JSON.stringify` numbers in a Docker request body (`2048 * 1024 * 1024` is an integer, not `2147483648.0`).
fn js(mut v: Value) -> Value {
    js_numbers(&mut v);
    v
}

fn docker_of(app: &AppState) -> &Docker {
    &app.workspace.docker
}

/// `String(data)` of a Docker reply body.
fn text_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => other.to_string(),
    }
}

/// `data?.message` of a Docker reply, as the TS printed it in its errors.
fn message_of(v: &Value) -> String {
    match v.get("message") {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => "undefined".into(),
    }
}

fn is_ws_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// `$WS_ROOT/ws/<id>`.
pub fn dir(id: &str) -> PathBuf {
    PathBuf::from(&WS.root).join("ws").join(id)
}

/// `$WS_ROOT/ws/<id>/project` (/workspace in the container).
pub fn project_dir(id: &str) -> PathBuf {
    dir(id).join("project")
}

pub fn get_workspace(app: &AppState, id: &str) -> Option<WorkspaceRow> {
    app.store
        .with_conn(|c| {
            c.query_row("SELECT id, template, net FROM workspaces WHERE id = ?", [id], |r| {
                Ok(WorkspaceRow { id: r.get(0)?, template: r.get(1)?, net: r.get(2)? })
            })
            .optional()
        })
        .ok()
        .flatten()
}

pub fn touch(app: &AppState, id: &str) {
    app.workspace.runtime.last_active.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), now_ms());
}

pub fn last_activity(app: &AppState, id: &str) -> Option<i64> {
    app.workspace.runtime.last_active.lock().unwrap_or_else(|e| e.into_inner()).get(id).copied()
}

/// Size of a project: its plan's (hosted plans) or the install's defaults.
pub fn spec_of(app: &AppState, id: &str) -> ProjectSpec {
    app.hosted().project_spec(id).unwrap_or(ProjectSpec { cpus: WS.cpus, memory_mb: WS.memory_mb, disk_mb: WS.disk_mb })
}

/// `$WS_HOST_ROOT/ws/<id>`: the same folder as the Docker host sees it.
fn host_dir(id: &str) -> String {
    format!("{}/ws/{id}", WS.host_root)
}

// Per-workspace settings kept by other modules: (table, workspace id column).
const SETTINGS_TABLES: &[(&str, &str)] = &[("workspace_dev", "id")];

/// Deletes the settings of workspace `id`, or (None) of workspaces that no longer exist. Returns how many rows went.
fn forget_settings(app: &AppState, id: Option<&str>) -> usize {
    let mut n = 0;
    for (table, col) in SETTINGS_TABLES {
        let r = app.store.with_conn(|c| match id {
            None => c.execute(&format!("DELETE FROM {table} WHERE {col} NOT IN (SELECT id FROM workspaces)"), []),
            Some(id) => c.execute(&format!("DELETE FROM {table} WHERE {col} = ?"), [id]),
        });
        // An error: the table is not there (feature off).
        n += r.unwrap_or(0);
    }
    n
}

fn helper_labels() -> Value {
    json!({ "runverse.ws.instance": WS.instance, "runverse.ws.role": "helper" })
}

/// Runs the root helper (XFS project quotas): no network, only the workspace storage mounted.
async fn helper(app: &AppState, cmd: Vec<String>) -> Result<(), RuntimeError> {
    let d = docker_of(app);
    let c: Value = d
        .call(
            "POST",
            "/containers/create",
            Some(&json!({
                "Image": WS.helper_image, "Cmd": cmd, "Labels": helper_labels(),
                "HostConfig": { "Privileged": true, "NetworkMode": "none", "AutoRemove": false, "Binds": [format!("{}:/ws", WS.host_root)] },
            })),
        )
        .await?;
    let cid = c.get("Id").and_then(Value::as_str).unwrap_or_default().to_string();
    let work = async {
        d.call::<Value>("POST", &format!("/containers/{cid}/start"), None).await?;
        let r: Value = d.call_with("POST", &format!("/containers/{cid}/wait"), None, &[200], Duration::from_secs(60)).await?;
        if r.get("StatusCode").and_then(Value::as_i64) != Some(0) {
            let logs = d.docker("GET", &format!("/containers/{cid}/logs?stdout=1&stderr=1"), None, DEFAULT_TIMEOUT).await?;
            let printable: String = text_of(&logs.data).chars().filter(|c| matches!(c, '\x20'..='\x7e' | '\n')).collect();
            let tail = &printable[printable.len().saturating_sub(300)..];
            return Err(RuntimeError::other(format!("quota helper failed: {tail}")));
        }
        Ok(())
    };
    let result = work.await;
    let removed = d.docker("DELETE", &format!("/containers/{cid}?force=1"), None, DEFAULT_TIMEOUT).await;
    result?;
    removed?;
    Ok(())
}

const QUOTA_BASE: u32 = 100_000;

async fn set_quota(app: &AppState, id: &str, net: u32, disk_mb: Option<f64>) -> Result<(), RuntimeError> {
    let disk_mb = disk_mb.unwrap_or_else(|| spec_of(app, id).disk_mb);
    let project = QUOTA_BASE + net;
    let cmd = vec![
        "xfs_quota".to_string(),
        "-x".into(),
        "-c".into(),
        format!("project -s -p /ws/ws/{id} {project}"),
        "-c".into(),
        format!("limit -p bhard={}m ihard={} {project}", js_fmt(disk_mb), js_fmt(WS.inodes)),
        "/ws".into(),
    ];
    helper(app, cmd).await?;
    app.hosted().disk_applied(id, disk_mb);
    Ok(())
}

/// Removes quota entries (limits set to 0 drop the entry).
async fn clear_quotas(app: &AppState, projects: &[u32]) -> Result<(), RuntimeError> {
    if projects.is_empty() {
        return Ok(());
    }
    let mut cmd = vec!["xfs_quota".to_string(), "-x".into()];
    for p in projects {
        cmd.push("-c".into());
        cmd.push(format!("limit -p bhard=0 ihard=0 {p}"));
    }
    cmd.push("/ws".into());
    helper(app, cmd).await
}

/// Quota project ids in a `report -p -n -N` output ("#<project> <used> <soft> <hard> …") that belong to workspaces.
fn parse_quota_report(report: &str) -> Vec<u32> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"#(\d+)\s").unwrap());
    RE.captures_iter(report)
        .filter_map(|m| m[1].parse::<u64>().ok())
        .filter(|p| *p >= QUOTA_BASE as u64 && *p < (QUOTA_BASE + NET_COUNT) as u64)
        .map(|p| p as u32)
        .collect()
}

/// Quota projects of workspaces on the storage.
async fn quota_projects(app: &AppState) -> Result<Vec<u32>, RuntimeError> {
    let d = docker_of(app);
    let c: Value = d
        .call(
            "POST",
            "/containers/create",
            Some(&json!({
                "Image": WS.helper_image, "Cmd": ["xfs_quota", "-x", "-c", "report -p -n -N", "/ws"], "Labels": helper_labels(),
                "HostConfig": { "Privileged": true, "NetworkMode": "none", "Binds": [format!("{}:/ws", WS.host_root)] },
            })),
        )
        .await?;
    let cid = c.get("Id").and_then(Value::as_str).unwrap_or_default().to_string();
    let work = async {
        d.call::<Value>("POST", &format!("/containers/{cid}/start"), None).await?;
        d.call_with::<Value>("POST", &format!("/containers/{cid}/wait"), None, &[200], Duration::from_secs(60)).await?;
        let logs = d.docker("GET", &format!("/containers/{cid}/logs?stdout=1"), None, DEFAULT_TIMEOUT).await?;
        Ok::<_, RuntimeError>(parse_quota_report(&text_of(&logs.data)))
    };
    let result = work.await;
    let removed = d.docker("DELETE", &format!("/containers/{cid}?force=1"), None, DEFAULT_TIMEOUT).await;
    let projects = result?;
    removed?;
    Ok(projects)
}

fn free_net(app: &AppState) -> Result<u32, RuntimeError> {
    for _ in 0..50 {
        let n = rand::random_range(0..NET_COUNT);
        let taken = app
            .store
            .with_conn(|c| c.query_row("SELECT 1 FROM workspaces WHERE net = ?", [n], |_| Ok(())).optional())
            .map_err(anyhow::Error::from)?;
        if taken.is_none() {
            return Ok(n);
        }
    }
    Err(RuntimeError::other("No free network range for a new workspace."))
}

/// Makes the workspace folder (with its disk quota) and fills it from a template or another workspace.
/// The link (id, token, expiry) is created by the caller; this just needs its id.
pub async fn create_files(app: &AppState, id: &str, template: &str, from: Option<&str>) -> Result<(), RuntimeError> {
    let net = free_net(app)?;
    app.store
        .with_conn(|c| c.execute("INSERT INTO workspaces (id, template, net, created_at) VALUES (?, ?, ?, ?)", rusqlite::params![id, template, net, now_ms()]))
        .map_err(anyhow::Error::from)?;
    let work = async {
        tokio::fs::create_dir_all(dir(id)).await.map_err(anyhow::Error::from)?;
        set_quota(app, id, net, None).await?;
        let mut ws = get_workspace(app, id).ok_or_else(|| RuntimeError::other("This workspace does not exist."))?;
        ensure_network(app, &mut ws).await?;
        match from {
            Some(from) => {
                // A copy of another workspace: everything, dependencies included (cp -a).
                let (src, dst) = (dir(from).join("project"), dir(id).join("project"));
                tokio::task::spawn_blocking(move || copy_tree(&src, &dst)).await.map_err(anyhow::Error::from)?.map_err(|e| RuntimeError::other(format!("cp failed: {e}")))?;
                tokio::fs::create_dir_all(dir(id).join("home")).await.map_err(anyhow::Error::from)?;
            }
            None => {
                tokio::fs::create_dir_all(project_dir(id)).await.map_err(anyhow::Error::from)?;
                tokio::fs::create_dir_all(dir(id).join("home")).await.map_err(anyhow::Error::from)?;
                let (archive, dst) = (super::templates::template_file(template), project_dir(id));
                tokio::task::spawn_blocking(move || extract_template(&archive, &dst))
                    .await
                    .map_err(anyhow::Error::from)?
                    .map_err(|e| RuntimeError::other(format!("tar failed: {e}")))?;
            }
        }
        Ok::<_, RuntimeError>(())
    };
    if let Err(e) = work.await {
        let _ = remove_files(app, id).await;
        let _ = docker_of(app).docker("DELETE", &format!("/networks/{}", network_name(id)), None, DEFAULT_TIMEOUT).await;
        let _ = app.store.with_conn(|c| c.execute("DELETE FROM workspaces WHERE id = ?", [id]));
        return Err(e);
    }
    Ok(())
}

/// `tar -xzf <archive> -C <dst>`, natively.
fn extract_template(archive: &Path, dst: &Path) -> std::io::Result<()> {
    let file = std::fs::File::open(archive)?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(std::io::BufReader::new(file)));
    tar.set_preserve_permissions(true);
    tar.set_preserve_mtime(true);
    tar.set_unpack_xattrs(false);
    tar.set_overwrite(true);
    tar.unpack(dst)
}

/// Sets a path's access and modification times without following a symlink.
fn set_times_nofollow(path: &Path, meta: &std::fs::Metadata) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let times = [
        libc::timespec { tv_sec: meta.atime() as libc::time_t, tv_nsec: meta.atime_nsec() as _ },
        libc::timespec { tv_sec: meta.mtime() as libc::time_t, tv_nsec: meta.mtime_nsec() as _ },
    ];
    // SAFETY: `c` is a valid NUL-terminated path and `times` holds two timespecs, as utimensat requires.
    let rc = unsafe { libc::utimensat(libc::AT_FDCWD, c.as_ptr(), times.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) };
    if rc == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

/// `cp -a src dst` (dst must not exist): folders, files and symlinks with their modes and times. Sockets,
/// fifos and devices are left out (a dev server's stray socket must not fail a copy).
pub(crate) fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let meta = std::fs::symlink_metadata(src)?;
    let ft = meta.file_type();
    if ft.is_symlink() {
        std::os::unix::fs::symlink(std::fs::read_link(src)?, dst)?;
        let _ = set_times_nofollow(dst, &meta);
    } else if ft.is_dir() {
        std::fs::create_dir(dst)?;
        // Writable while it is filled, its own mode afterwards.
        std::fs::set_permissions(dst, std::fs::Permissions::from_mode(0o700))?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_tree(&entry.path(), &dst.join(entry.file_name()))?;
        }
        std::fs::set_permissions(dst, std::fs::Permissions::from_mode(meta.permissions().mode() & 0o7777))?;
        let _ = set_times_nofollow(dst, &meta);
    } else if ft.is_file() {
        std::fs::copy(src, dst)?;
        std::fs::set_permissions(dst, std::fs::Permissions::from_mode(meta.permissions().mode() & 0o7777))?;
        let _ = set_times_nofollow(dst, &meta);
    }
    Ok(())
}

/// `chmod -R u+rwX`: files a program made read-only must still go. Symlinks are not followed.
fn make_removable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let Ok(meta) = std::fs::symlink_metadata(path) else { return };
    let mode = meta.permissions().mode() & 0o7777;
    if meta.is_dir() {
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode | 0o700));
        if let Ok(entries) = std::fs::read_dir(path) {
            for e in entries.flatten() {
                make_removable(&e.path());
            }
        }
    } else if meta.is_file() {
        let x = if mode & 0o111 != 0 { 0o100 } else { 0 };
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode | 0o600 | x));
    }
}

async fn remove_files(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    let d = dir(id);
    let target = d.clone();
    let _ = tokio::task::spawn_blocking(move || make_removable(&target)).await;
    match tokio::fs::remove_dir_all(&d).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        // Not ours to delete (made by another user): the root helper does it.
        Err(_) if is_ws_id(id) => helper(app, vec!["rm".into(), "-rf".into(), format!("/ws/ws/{id}")]).await,
        Err(_) => Ok(()),
    }
}

// ---- Containers ----

/// `GET /containers/<name>/json`: None when there is no such container.
async fn inspect(docker: &Docker, id: &str) -> Result<Option<Value>, DockerError> {
    let r = docker.docker("GET", &format!("/containers/{}/json", container_name(id)), None, DEFAULT_TIMEOUT).await?;
    Ok((r.status == 200).then_some(r.data))
}

fn is_up(state: &Option<Value>) -> bool {
    state.as_ref().and_then(|s| s.pointer("/State/Running")).and_then(Value::as_bool).unwrap_or(false)
}

async fn running_with(docker: &Docker, id: &str) -> Result<bool, DockerError> {
    Ok(is_up(&inspect(docker, id).await?))
}

pub async fn is_running(app: &AppState, id: &str) -> Result<bool, RuntimeError> {
    Ok(running_with(docker_of(app), id).await?)
}

/// Ids of this install's running workspaces.
pub async fn running(app: &AppState) -> Result<Vec<String>, RuntimeError> {
    let f = filters(&json!({ "label": [format!("runverse.ws.instance={}", WS.instance), "runverse.ws.role=workspace"] }));
    let list: Vec<Value> = docker_of(app).call("GET", &format!("/containers/json?filters={f}"), None).await?;
    Ok(list
        .iter()
        .filter_map(|c| c.pointer("/Labels/runverse.ws").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect())
}

async fn ensure_network(app: &AppState, ws: &mut WorkspaceRow) -> Result<(), RuntimeError> {
    let d = docker_of(app);
    let name = network_name(&ws.id);
    if d.docker("GET", &format!("/networks/{name}"), None, DEFAULT_TIMEOUT).await?.status == 200 {
        return Ok(());
    }
    for _ in 0..5 {
        let s = subnet(ws.net);
        let res = d
            .docker(
                "POST",
                "/networks/create",
                Some(&json!({
                    "Name": name, "Driver": "bridge", "EnableIPv6": false,
                    "Options": { "com.docker.network.bridge.name": bridge_name(&ws.id) },
                    // Fixed addresses are .2 (workspace), .3 (API), .10-.13 (databases); anything else gets .4-.7.
                    "IPAM": { "Config": [{ "Subnet": s.cidr, "Gateway": s.gateway, "IPRange": format!("{}/30", s.ip(4)) }] },
                    "Labels": { "runverse.ws": ws.id, "runverse.ws.instance": WS.instance },
                })),
                DEFAULT_TIMEOUT,
            )
            .await?;
        if res.status == 201 {
            return Ok(());
        }
        let msg = message_of(&res.data);
        // Another install on this host took that range: pick another one.
        if msg.to_lowercase().contains("overlap") {
            ws.net = free_net(app)?;
            app.store
                .with_conn(|c| c.execute("UPDATE workspaces SET net = ? WHERE id = ?", rusqlite::params![ws.net, ws.id]))
                .map_err(anyhow::Error::from)?;
            continue;
        }
        return Err(DockerError { status: res.status, message: format!("network: {msg}"), io: None }.into());
    }
    Err(RuntimeError::other("Could not create the workspace network."))
}

/// The body of `POST /containers/create` for a workspace.
fn container_spec(ws: &WorkspaceRow, size: &ProjectSpec) -> Value {
    let s = subnet(ws.net);
    let host = host_dir(&ws.id);
    let net = network_name(&ws.id);
    let preview_host = url::Url::parse(&preview_url(&ws.id, 1)).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
    let parent: Vec<&str> = preview_host.split('.').skip(1).collect();
    let memory = size.memory_mb * 1024.0 * 1024.0;
    let extra_hosts: Vec<String> = SERVICES.iter().map(|(name, n)| format!("{name}:{}", s.ip(*n))).collect();
    js(json!({
        "Image": WS.image,
        "User": "1000:1000",
        "Hostname": "workspace",
        "WorkingDir": "/workspace",
        "Env": [
            format!("RUNVERSE_WORKSPACE={}", ws.id),
            format!("RUNVERSE_PREVIEW_URL={}", preview_url(&ws.id, 0).replacen("-0.", "-{port}.", 1)),
            format!("RUNVERSE_PREVIEW_ORIGINS={}", preview_origins()),
            // Vite (6+) refuses hosts it doesn't know; this adds the preview addresses.
            format!("__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.{}", parent.join(".")),
        ],
        "Labels": { "runverse.ws": ws.id, "runverse.ws.instance": WS.instance, "runverse.ws.role": "workspace" },
        "StopTimeout": 3,
        "HostConfig": {
            "Runtime": WS.runtime,
            "ReadonlyRootfs": true,
            "CapDrop": ["ALL"],
            "SecurityOpt": ["no-new-privileges"],
            "Memory": memory,
            "MemorySwap": memory,
            "NanoCpus": js_round(size.cpus * 1e9),
            // gVisor runs the sandbox's own threads under this limit; RLIMIT_NPROC caps the user's processes.
            "PidsLimit": 8192,
            "Ulimits": [{ "Name": "nproc", "Soft": WS.processes, "Hard": WS.processes }, { "Name": "nofile", "Soft": 65536, "Hard": 65536 }],
            "Tmpfs": { "/tmp": format!("rw,exec,nosuid,nodev,size={}m", js_fmt(WS.tmp_mb)) },
            "Binds": [
                format!("{host}/project:/workspace"),
                format!("{host}/home:/home/rv"),
                format!("{}/resolv.conf:/etc/resolv.conf:ro", WS.host_root),
            ],
            "ExtraHosts": extra_hosts,
            "NetworkMode": net,
            "LogConfig": { "Type": "json-file", "Config": { "max-size": "1m", "max-file": "1" } },
            "RestartPolicy": { "Name": "no" },
        },
        "NetworkingConfig": { "EndpointsConfig": { net.clone(): { "IPAMConfig": { "IPv4Address": s.workspace } } } },
    }))
}

async fn create_container(app: &AppState, ws: &WorkspaceRow) -> Result<(), RuntimeError> {
    let spec = container_spec(ws, &spec_of(app, &ws.id));
    docker_of(app).call::<Value>("POST", &format!("/containers/create?name={}", container_name(&ws.id)), Some(&spec)).await?;
    Ok(())
}

/// The API joins the workspace network as .3 so it can reach the preview relay; workspaces can't reach the
/// API (it listens on its own network only).
async fn connect_api(app: &AppState, ws: &WorkspaceRow) -> Result<(), RuntimeError> {
    let r = docker_of(app)
        .docker(
            "POST",
            &format!("/networks/{}/connect", network_name(&ws.id)),
            Some(&json!({ "Container": WS.api_container, "EndpointConfig": { "IPAMConfig": { "IPv4Address": subnet(ws.net).api } } })),
            DEFAULT_TIMEOUT,
        )
        .await?;
    static ATTACHED: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)already exists|already attached|is already").unwrap());
    let msg = message_of(&r.data);
    if r.status != 200 && !ATTACHED.is_match(&msg) {
        return Err(DockerError { status: r.status, message: format!("connect: {msg}"), io: None }.into());
    }
    Ok(())
}

/// Starts the workspace container (creating its network and container the first time). Concurrent calls
/// for one id share one start.
pub async fn start(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    let shared = {
        let mut map = lock(&app.workspace.runtime.starting);
        match map.get(id) {
            Some(f) => f.clone(),
            None => {
                let (a, i) = (app.clone(), id.to_string());
                // Its own task, so the start finishes even if every caller goes away (like a JS promise).
                let task = tokio::spawn(async move {
                    // Forgotten when done, even if the start panics (`finally` in the TS).
                    struct Done(AppState, String);
                    impl Drop for Done {
                        fn drop(&mut self) {
                            lock(&self.0.workspace.runtime.starting).remove(&self.1);
                        }
                    }
                    let _done = Done(a.clone(), i.clone());
                    start_now(&a, &i).await
                });
                let f: SharedStart = async move { task.await.unwrap_or_else(|e| Err(RuntimeError::other(e))) }.boxed().shared();
                map.insert(id.to_string(), f.clone());
                f
            }
        }
    };
    shared.await
}

async fn start_now(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    let mut ws = get_workspace(app, id).ok_or_else(|| RuntimeError::other("This workspace does not exist."))?;
    let d = docker_of(app);
    let state = inspect(d, id).await?;
    if is_up(&state) {
        connect_api(app, &ws).await?;
        touch(app, id);
        return Ok(());
    }
    app.hosted().start_gate(id)?; // hosted plans: an empty fuel tank keeps the project asleep
    crate::limits::slots::can_start(app, id).await?;
    let busy = running(app).await?;
    if busy.len() as f64 >= WS.max_running {
        return Err(RuntimeError::Busy(format!(
            "All {} workspace slots are in use right now. Try again in a few minutes.",
            js_fmt(WS.max_running)
        )));
    }
    ensure_network(app, &mut ws).await?;
    // A size change (plan or picked size) takes effect here: the stopped container is made again.
    let size = spec_of(app, id);
    let mut existing = state;
    if let Some(e) = &existing {
        let memory = e.pointer("/HostConfig/Memory").and_then(Value::as_f64);
        let cpus = e.pointer("/HostConfig/NanoCpus").and_then(Value::as_f64);
        if memory != Some(size.memory_mb * 1024.0 * 1024.0) || cpus != Some(js_round(size.cpus * 1e9)) {
            d.docker("DELETE", &format!("/containers/{}?force=1", container_name(id)), None, DEFAULT_TIMEOUT).await?;
            existing = None;
        }
    }
    if app.hosted().project_spec(id).is_some() && app.hosted().disk_of(id) != Some(size.disk_mb) {
        set_quota(app, id, ws.net, Some(size.disk_mb)).await?;
    }
    if existing.is_none() {
        create_container(app, &ws).await?;
    }
    d.call_with::<Value>("POST", &format!("/containers/{}/start", container_name(id)), None, &[204, 304], DEFAULT_TIMEOUT).await?;
    connect_api(app, &ws).await?;
    touch(app, id);
    if let Err(e) = crate::limits::abuse::after_start(app, id).await {
        tracing::debug!("after start of {id}: {e:#}");
    }
    let a = app.clone();
    let i = id.to_string();
    tokio::spawn(async move {
        let _ = crate::db::start_dbs(&a, &i).await; // the panel shows their progress
    });
    super::devserver::on_start(app, id, &ws.template);
    Ok(())
}

/// A workspace stopped or is going away (`onStop` in the TS): its shells end and its slot is free.
fn on_stop(app: &AppState, id: &str) {
    super::terminal::drop_sessions(app, id);
    crate::limits::slots::released(app, id);
}

pub async fn stop(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    lock(&app.workspace.runtime.last_active).remove(id);
    on_stop(app, id);
    let d = docker_of(app);
    d.docker("POST", &format!("/containers/{}/stop?t=3", container_name(id)), None, Duration::from_secs(30)).await?;
    let _ = crate::db::stop_dbs(app, id).await;
    d.docker("POST", &format!("/networks/{}/disconnect", network_name(id)), Some(&json!({ "Container": WS.api_container, "Force": true })), DEFAULT_TIMEOUT)
        .await?;
    Ok(())
}

/// Stop, then start: the way out of a stuck workspace (a fork bomb, a runaway process).
pub async fn restart(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    docker_of(app).docker("POST", &format!("/containers/{}/kill", container_name(id)), None, DEFAULT_TIMEOUT).await?;
    stop(app, id).await?;
    start(app, id).await
}

/// Removes a workspace network: every container on it is disconnected first. 404 is fine.
async fn remove_network(app: &AppState, name: &str) -> Result<bool, RuntimeError> {
    let d = docker_of(app);
    let r = d.docker("GET", &format!("/networks/{name}"), None, DEFAULT_TIMEOUT).await?;
    if r.status == 404 {
        return Ok(false);
    }
    if let Some(containers) = r.data.get("Containers").and_then(Value::as_object) {
        for c in containers.keys() {
            d.docker("POST", &format!("/networks/{name}/disconnect"), Some(&json!({ "Container": c, "Force": true })), DEFAULT_TIMEOUT).await?;
        }
    }
    let del = d.docker("DELETE", &format!("/networks/{name}"), None, DEFAULT_TIMEOUT).await?;
    if ![204, 404].contains(&del.status) {
        return Err(DockerError { status: del.status, message: format!("network {name}: {}", message_of(&del.data)), io: None }.into());
    }
    Ok(del.status == 204)
}

async fn remove_container(app: &AppState, id: &str) -> Result<bool, RuntimeError> {
    let r = docker_of(app).docker("DELETE", &format!("/containers/{id}?force=1&v=1"), None, DEFAULT_TIMEOUT).await?;
    if ![204, 404].contains(&r.status) {
        return Err(DockerError { status: r.status, message: format!("container {id}: {}", message_of(&r.data)), io: None }.into());
    }
    Ok(r.status == 204)
}

/// `Names[0]` without its leading slash (`undefined` when there is none, as the TS printed it).
fn first_name(c: &Value) -> String {
    c.pointer("/Names/0").and_then(Value::as_str).map(|n| n.strip_prefix('/').unwrap_or(n).to_string()).unwrap_or_else(|| "undefined".into())
}

/// Deletes everything a workspace has: shells, database sidecars with their disks, the workspace container,
/// its network (and so its /28), its files and disk quota, the preview's cookie names, its dev server
/// settings (the supervisor's state lives in the container's /tmp, so it goes with the container) and its
/// rows. Safe to call again: each step skips what is already gone. If a step fails, the link is expired at
/// once (nobody can use the workspace any more), its rows are kept and the reaper tries again a minute
/// later. Returns what it removed.
pub async fn destroy(app: &AppState, id: &str) -> Result<Vec<String>, RuntimeError> {
    let mut removed: Vec<String> = vec![];
    let mut errors: Vec<String> = vec![];
    let now = now_ms();
    let _ = app.store.with_conn(|c| c.execute("UPDATE snippets SET expires_at = ? WHERE id = ? AND expires_at > ?", rusqlite::params![now, id, now]));
    lock(&app.workspace.runtime.last_active).remove(id);
    on_stop(app, id); // shells
    let ws = get_workspace(app, id);

    match crate::db::delete_dbs(app, id).await {
        Ok(r) => removed.extend(r),
        Err(e) => errors.push(format!("databases: {e:#}")),
    }
    let containers = async {
        let f = filters(&json!({ "label": [format!("runverse.ws={id}")] }));
        let list: Vec<Value> = docker_of(app).call("GET", &format!("/containers/json?all=1&filters={f}"), None).await?;
        let mut out = vec![];
        for c in &list {
            let cid = c.get("Id").and_then(Value::as_str).unwrap_or_default();
            if remove_container(app, cid).await? {
                out.push(format!("container {}", first_name(c)));
            }
        }
        Ok::<_, RuntimeError>(out)
    };
    match containers.await {
        Ok(r) => removed.extend(r),
        Err(e) => errors.push(format!("containers: {e}")),
    }
    match remove_network(app, &network_name(id)).await {
        Ok(true) => removed.push(format!(
            "network {}{}",
            network_name(id),
            ws.as_ref().map(|w| format!(" ({})", subnet(w.net).cidr)).unwrap_or_default()
        )),
        Ok(false) => {}
        Err(e) => errors.push(format!("network: {e}")),
    }
    if dir(id).exists() {
        let files = async {
            remove_files(app, id).await?;
            if dir(id).exists() {
                return Err(RuntimeError::other(format!("{} is still there", dir(id).display())));
            }
            Ok(())
        };
        match files.await {
            Ok(()) => removed.push(format!("files {}", host_dir(id))),
            Err(e) => errors.push(format!("files: {e}")),
        }
    }
    if let Some(w) = &ws {
        match clear_quotas(app, &[QUOTA_BASE + w.net]).await {
            Ok(()) => removed.push(format!("quota project {}", QUOTA_BASE + w.net)),
            Err(e) => errors.push(format!("quota: {e}")),
        }
    }
    if !errors.is_empty() {
        return Err(RuntimeError::other(format!("workspace {id} not fully deleted, will retry: {}", errors.join("; "))));
    }
    let names = super::cookies::forget_names(app, id);
    if names > 0 {
        removed.push(format!("{names} preview cookie names"));
    }
    if forget_settings(app, Some(id)) > 0 {
        removed.push("dev server settings".into());
    }
    let _ = app.store.with_conn(|c| {
        c.execute("DELETE FROM workspaces WHERE id = ?", [id])?;
        c.execute("DELETE FROM snippets WHERE id = ?", [id])
    });
    removed.push("rows".into());
    Ok(removed)
}

/// The workspace id in a name like `rvw-<id>` or `/rvw-<id>-<engine>`.
fn name_id(n: &str) -> Option<String> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/?rvw-([a-z0-9]{8})(-[a-z]+)?$").unwrap());
    RE.captures(n).map(|m| m[1].to_string())
}

fn label<'a>(labels: Option<&'a Map<String, Value>>, key: &str) -> Option<&'a str> {
    labels.and_then(|l| l.get(key)).and_then(Value::as_str)
}

/// Startup sweep: whatever is left of workspaces that no longer exist (a crash or an older version that
/// deleted less): containers, networks, database sidecars and disks, folders, quota entries and rows.
pub async fn sweep_orphans(app: &AppState) -> Result<Vec<String>, RuntimeError> {
    let ids: HashSet<String> = app
        .store
        .with_conn(|c| {
            let mut st = c.prepare("SELECT id FROM workspaces")?;
            st.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()
        })
        .map_err(anyhow::Error::from)?;
    let exists = |id: &str| ids.contains(id);
    let mut removed: Vec<String> = vec![];
    let mut errors: Vec<String> = vec![];
    let d = docker_of(app);
    // Objects without an instance label (database sidecars made before 1.1.1, stray rvw-* objects) belong to
    // the install named on their workspace network, if that network is still there.
    let networks: Vec<Value> = d.call("GET", "/networks", None).await?;
    let net_instance: HashMap<String, String> = networks
        .iter()
        .filter_map(|n| {
            let inst = label(n.get("Labels").and_then(Value::as_object), "runverse.ws.instance").filter(|s| !s.is_empty())?;
            Some((n.get("Name").and_then(Value::as_str).unwrap_or_default().to_string(), inst.to_string()))
        })
        .collect();
    let ours = |labels: Option<&Map<String, Value>>, ws: &str| -> bool {
        if let Some(inst) = label(labels, "runverse.ws.instance").filter(|s| !s.is_empty()) {
            return inst == WS.instance;
        }
        match net_instance.get(&network_name(ws)) {
            Some(inst) => *inst == WS.instance,
            None => owned(labels),
        }
    };

    // Containers: this install's workspace containers, and stray rvw-* ones (database sidecars are below).
    let containers = async {
        let list: Vec<Value> = d.call("GET", "/containers/json?all=1", None).await?;
        let mut out = vec![];
        for c in &list {
            let empty = Map::new();
            let labels = c.get("Labels").and_then(Value::as_object).unwrap_or(&empty);
            let truthy = |k: &str| labels.get(k).is_some_and(|v| !matches!(v, Value::Null) && v.as_str() != Some(""));
            if truthy("runverse.db") || label(Some(labels), "runverse.ws.role") == Some("helper") {
                continue;
            }
            let ws = match labels.get("runverse.ws") {
                Some(Value::String(s)) => Some(s.clone()),
                _ => c.get("Names").and_then(Value::as_array).and_then(|names| names.iter().filter_map(Value::as_str).find_map(name_id)),
            };
            let Some(ws) = ws.filter(|w| !w.is_empty()) else { continue };
            if ours(Some(labels), &ws) && !exists(&ws) {
                let cid = c.get("Id").and_then(Value::as_str).unwrap_or_default();
                if remove_container(app, cid).await? {
                    out.push(format!("container {}", first_name(c)));
                }
            }
        }
        Ok::<_, RuntimeError>(out)
    };
    match containers.await {
        Ok(r) => removed.extend(r),
        Err(e) => errors.push(format!("containers: {e}")),
    }

    let exists_dyn = |id: &str| ids.contains(id);
    let ours_dyn = |labels: &HashMap<String, String>, ws: &str| {
        let m: Map<String, Value> = labels.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect();
        ours(Some(&m), ws)
    };
    match crate::db::sweep_dbs(app, &exists_dyn, &ours_dyn).await {
        Ok(r) => removed.extend(r),
        Err(e) => errors.push(format!("databases: {e:#}")),
    }

    // Networks: rvw-<id> of workspaces that no longer exist.
    let nets = async {
        let mut out = vec![];
        for n in &networks {
            let labels = n.get("Labels").and_then(Value::as_object);
            let name = n.get("Name").and_then(Value::as_str).unwrap_or_default();
            let ws = match label(labels, "runverse.ws") {
                Some(s) => Some(s.to_string()),
                None => name_id(name),
            };
            let Some(ws) = ws.filter(|w| !w.is_empty()) else { continue };
            if name == network_name(&ws) && owned(labels) && !exists(&ws) && remove_network(app, name).await? {
                out.push(format!("network {name}"));
            }
        }
        Ok::<_, RuntimeError>(out)
    };
    match nets.await {
        Ok(r) => removed.extend(r),
        Err(e) => errors.push(format!("networks: {e}")),
    }

    // Folders and quota entries on this install's storage.
    let files = async {
        let mut out = vec![];
        let Ok(mut rd) = tokio::fs::read_dir(PathBuf::from(&WS.root).join("ws")).await else { return Ok(out) };
        while let Ok(Some(e)) = rd.next_entry().await {
            let name = e.file_name().to_string_lossy().into_owned();
            if e.file_type().await.is_ok_and(|t| t.is_dir()) && !exists(&name) {
                remove_files(app, &name).await?;
                out.push(format!("files {}", host_dir(&name)));
            }
        }
        Ok::<_, RuntimeError>(out)
    };
    match files.await {
        Ok(r) => removed.extend(r),
        Err(e) => errors.push(format!("files: {e}")),
    }
    let quota = async {
        let nets: HashSet<u32> = app
            .store
            .with_conn(|c| {
                let mut st = c.prepare("SELECT net FROM workspaces")?;
                st.query_map([], |r| r.get::<_, u32>(0))?.collect::<Result<Vec<u32>, _>>()
            })
            .map_err(anyhow::Error::from)?
            .into_iter()
            .map(|n| QUOTA_BASE + n)
            .collect();
        let stale: Vec<u32> = quota_projects(app).await?.into_iter().filter(|p| !nets.contains(p)).collect();
        clear_quotas(app, &stale).await?;
        Ok::<_, RuntimeError>(stale.iter().map(|p| format!("quota project {p}")).collect::<Vec<_>>())
    };
    match quota.await {
        Ok(r) => removed.extend(r),
        Err(e) => errors.push(format!("quota: {e}")),
    }
    let names = super::cookies::forget_orphan_names(app);
    if names > 0 {
        removed.push(format!("{names} preview cookie names"));
    }
    let settings = forget_settings(app, None);
    if settings > 0 {
        removed.push(format!("{settings} dev server settings"));
    }
    if !errors.is_empty() {
        removed.push(format!("(failed: {})", errors.join("; ")));
    }
    Ok(removed)
}

/// For the databases group: the workspace network exists and the API is on it.
pub async fn workspace_network(app: &AppState, id: &str) -> Result<(), RuntimeError> {
    let mut ws = get_workspace(app, id).ok_or_else(|| RuntimeError::other("This workspace does not exist."))?;
    ensure_network(app, &mut ws).await?;
    connect_api(app, &ws).await
}

/// Fixed address of a database sidecar (mariadb, mysql, postgres, mongo, redis) on its workspace network.
pub fn service_ip(app: &AppState, id: &str, host: &str) -> Option<String> {
    let ws = get_workspace(app, id)?;
    let n = SERVICES.iter().find(|(h, _)| *h == host)?.1;
    Some(subnet(ws.net).ip(n))
}

/// The workspace's address for the preview relay.
pub fn relay_address(app: &AppState, id: &str) -> Option<String> {
    get_workspace(app, id).map(|ws| subnet(ws.net).workspace)
}

/// The IP the API listens on: with workspaces on, its address on its own network (`API_SERVICE_NAME`,
/// default `api`), never a workspace network; otherwise 0.0.0.0.
pub async fn bind_address() -> String {
    if !WS.enabled {
        return "0.0.0.0".into();
    }
    let name = std::env::var("API_SERVICE_NAME").unwrap_or_else(|_| "api".into());
    match tokio::net::lookup_host((name.as_str(), 0)).await {
        Ok(addrs) => addrs.filter(|a| a.is_ipv4()).map(|a| a.ip().to_string()).next().unwrap_or_else(|| "0.0.0.0".into()),
        Err(_) => "0.0.0.0".into(),
    }
}

/// At startup (workspaces on): file access for the databases group, resolv.conf, fresh idle periods for
/// running workspaces, the reaper every minute and the orphan sweep. Returns at once when workspaces are off.
pub async fn init_workspaces(app: &AppState) -> anyhow::Result<()> {
    if !WS.enabled {
        return Ok(());
    }
    // The databases group reads and writes .runverse/env.sh, .env and SQLite files through us: straight
    // from disk when the workspace sleeps, through the container while it runs (so file watchers see it).
    app.db.set_workspace_files(Arc::new(DiskFiles { docker: app.workspace.docker.clone() }));
    tokio::fs::create_dir_all(PathBuf::from(&WS.root).join("ws")).await?;
    let resolv: Vec<String> = WS.dns.iter().map(|d| format!("nameserver {d}")).collect();
    tokio::fs::write(PathBuf::from(&WS.root).join("resolv.conf"), format!("{}\noptions ndots:0 timeout:2\n", resolv.join("\n"))).await?;
    // Dev servers: forget settings of deleted workspaces, "Start on open" for running ones (registerDevServer).
    let a = app.clone();
    tokio::spawn(async move { super::devserver::init(&a).await });
    // Workspaces already running (the API restarted): give them a fresh idle period.
    for id in running(app).await.unwrap_or_default() {
        touch(app, &id);
        if let Some(ws) = get_workspace(app, &id)
            && let Err(e) = connect_api(app, &ws).await
        {
            tracing::error!("{e}");
        }
    }
    // Then, once at startup: leftovers of workspaces that no longer exist.
    let weak = app.downgrade();
    tokio::spawn(async move {
        let Some(app) = weak.upgrade() else { return };
        reap(&app).await;
        match sweep_orphans(&app).await {
            Ok(removed) if removed.is_empty() => tracing::info!("orphan sweep: nothing left over"),
            Ok(removed) => tracing::info!("orphan sweep removed: {}", removed.join(", ")),
            Err(e) => tracing::error!("{e}"),
        }
    });
    // Every minute: stop idle workspaces, delete those whose link expired or was deleted.
    let weak = app.downgrade();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(60));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        every.tick().await;
        loop {
            every.tick().await;
            let Some(app) = weak.upgrade() else { break };
            reap(&app).await;
        }
    });
    tracing::info!("workspaces on: {}, runtime {}, up to {} running", WS.instance, WS.runtime, js_fmt(WS.max_running));
    Ok(())
}

/// One pass of the reaper (skipped while another one runs).
async fn reap(app: &AppState) {
    let flag = &app.workspace.runtime.reaping;
    if flag.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Err(e) = reap_once(app).await {
        tracing::error!("{e}");
    }
    flag.store(false, Ordering::SeqCst);
}

async fn reap_once(app: &AppState) -> Result<(), RuntimeError> {
    for id in running(app).await? {
        let Some(at) = last_activity(app, &id) else {
            touch(app, &id);
            continue;
        };
        if (now_ms() - at) as f64 > crate::limits::idle_limit_ms(app, Some(&id)) {
            tracing::info!("workspace {id} idle, stopping");
            if let Err(e) = stop(app, &id).await {
                tracing::error!("{e}");
            }
        }
    }
    // Workspaces to delete: their link expired or is gone.
    let dead: Vec<String> = app
        .store
        .with_conn(|c| {
            let mut st = c.prepare(
                "SELECT id FROM snippets WHERE kind = 'workspace' AND expires_at <= ?
  UNION SELECT id FROM workspaces WHERE id NOT IN (SELECT id FROM snippets)",
            )?;
            st.query_map([now_ms()], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()
        })
        .map_err(anyhow::Error::from)?;
    for id in dead {
        match destroy(app, &id).await {
            Ok(removed) => tracing::info!("workspace {id} expired or deleted, removed: {}", removed.join(", ")),
            Err(e) => tracing::error!("{e}"),
        }
    }
    Ok(())
}

/// A path from the databases group (fixed names: .runverse/env.sh, .env, database/*.sqlite), relative to
/// /workspace. Err when it would leave the project.
fn safe_rel(p: &str, allow_empty: bool) -> anyhow::Result<String> {
    let r = p.trim_start_matches('/');
    if (r.is_empty() && !allow_empty) || r.split('/').any(|x| x == ".." || x == ".") {
        anyhow::bail!("That path is outside the workspace.");
    }
    Ok(r.to_string())
}

/// Octal like `mode.toString(8)`.
fn octal(mode: u32) -> String {
    format!("{mode:o}")
}

/// The workspace group's file access for the databases group (`setWorkspaceFiles` in the TS).
struct DiskFiles {
    docker: Docker,
}

#[async_trait::async_trait]
impl crate::db::files::WorkspaceFiles for DiskFiles {
    async fn read(&self, id: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>> {
        let rel = safe_rel(path, false)?;
        Ok(tokio::fs::read(project_dir(id).join(rel)).await.ok())
    }

    async fn write(&self, id: &str, path: &str, data: Vec<u8>, mode: u32) -> anyhow::Result<()> {
        let rel = safe_rel(path, false)?;
        if running_with(&self.docker, id).await? {
            let target = format!("/workspace/{rel}");
            let mode = octal(mode);
            let cmd = ["sh", "-c", "mkdir -p -- \"$(dirname -- \"$1\")\" && cat > \"$1\" && chmod \"$2\" \"$1\"", "sh", target.as_str(), mode.as_str()];
            let r = self.docker.exec_input(&container_name(id), &cmd, Some(data), DEFAULT_TIMEOUT).await?;
            if r.code != 0 {
                let out = r.output.trim();
                anyhow::bail!("{}", if out.is_empty() { "Could not write the file." } else { out });
            }
            return Ok(());
        }
        let full = project_dir(id).join(&rel);
        if let Some(parent) = full.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        // Like fs.writeFile with a mode: the mode applies when the file is created.
        let mut f = tokio::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(&full).await?;
        tokio::io::AsyncWriteExt::write_all(&mut f, &data).await?;
        tokio::io::AsyncWriteExt::flush(&mut f).await?;
        Ok(())
    }

    async fn list(&self, id: &str, dir: &str) -> anyhow::Result<Vec<String>> {
        let rel = safe_rel(dir, true)?;
        let mut out = vec![];
        let Ok(mut rd) = tokio::fs::read_dir(project_dir(id).join(rel)).await else { return Ok(out) };
        while let Ok(Some(e)) = rd.next_entry().await {
            if e.file_type().await.is_ok_and(|t| t.is_file()) {
                out.push(e.file_name().to_string_lossy().into_owned());
            }
        }
        Ok(out)
    }

    async fn remove(&self, id: &str, path: &str) -> anyhow::Result<()> {
        let rel = safe_rel(path, false)?;
        match tokio::fs::remove_file(project_dir(id).join(rel)).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    fn local_path(&self, id: &str, path: &str) -> Option<PathBuf> {
        safe_rel(path, false).ok().map(|rel| project_dir(id).join(rel))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_report() {
        let report = "#0 0 0 0 00 [--------]\n#100001 1024 0 3145728 00 [--------]\n#100000\t5 0 0\n#99999 1 0 0\n#362145 1 0 0\n";
        assert_eq!(parse_quota_report(report), vec![100001, 100000]);
    }

    #[test]
    fn names_and_paths() {
        assert_eq!(name_id("/rvw-abcd1234-postgres").as_deref(), Some("abcd1234"));
        assert_eq!(name_id("rvw-abcd1234").as_deref(), Some("abcd1234"));
        assert_eq!(name_id("rvw-abcd123"), None);
        assert_eq!(name_id("rvw-abcd1234-Pg"), None);
        assert_eq!(safe_rel("/.runverse/env.sh", false).unwrap(), ".runverse/env.sh");
        assert!(safe_rel("", false).is_err());
        assert_eq!(safe_rel("", true).unwrap(), "");
        assert!(safe_rel("a/../b", false).is_err());
        assert!(safe_rel("./a", false).is_err());
        assert_eq!(octal(0o644), "644");
    }

    #[test]
    fn container_body() {
        let ws = WorkspaceRow { id: "abcdefgh".into(), template: "react".into(), net: 1 };
        let spec = container_spec(&ws, &ProjectSpec { cpus: 1.5, memory_mb: 2048.0, disk_mb: 3072.0 });
        assert_eq!(spec["HostConfig"]["Memory"], json!(2147483648_i64));
        assert_eq!(spec["HostConfig"]["NanoCpus"], json!(1500000000_i64));
        assert_eq!(spec["NetworkingConfig"]["EndpointsConfig"]["rvw-abcdefgh"]["IPAMConfig"]["IPv4Address"], "10.192.0.18");
        assert_eq!(spec["HostConfig"]["ExtraHosts"][0], "mariadb:10.192.0.26");
        let keys: Vec<&String> = spec.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["Image", "User", "Hostname", "WorkingDir", "Env", "Labels", "StopTimeout", "HostConfig", "NetworkingConfig"]);
    }

    #[test]
    fn copies_a_tree() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("rv-copy-{}", crate::util::random_hex(6)));
        let src = base.join("src");
        std::fs::create_dir_all(src.join("a/b")).unwrap();
        std::fs::write(src.join("a/b/f.txt"), "hi").unwrap();
        std::fs::set_permissions(src.join("a/b/f.txt"), std::fs::Permissions::from_mode(0o444)).unwrap();
        std::os::unix::fs::symlink("a/b/f.txt", src.join("link")).unwrap();
        copy_tree(&src, &base.join("dst")).unwrap();
        assert_eq!(std::fs::read_to_string(base.join("dst/a/b/f.txt")).unwrap(), "hi");
        assert_eq!(std::fs::read_link(base.join("dst/link")).unwrap(), PathBuf::from("a/b/f.txt"));
        assert_eq!(std::fs::metadata(base.join("dst/a/b/f.txt")).unwrap().permissions().mode() & 0o777, 0o444);
        make_removable(&base);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn extracts_a_template() {
        let base = std::env::temp_dir().join(format!("rv-tpl-{}", crate::util::random_hex(6)));
        std::fs::create_dir_all(base.join("out")).unwrap();
        let archive = base.join("t.tar.gz");
        {
            let gz = flate2::write::GzEncoder::new(std::fs::File::create(&archive).unwrap(), flate2::Compression::default());
            let mut b = tar::Builder::new(gz);
            let mut h = tar::Header::new_gnu();
            h.set_size(5);
            h.set_mode(0o644);
            h.set_cksum();
            b.append_data(&mut h, "./src/App.jsx", &b"hello"[..]).unwrap();
            b.into_inner().unwrap().finish().unwrap();
        }
        extract_template(&archive, &base.join("out")).unwrap();
        assert_eq!(std::fs::read_to_string(base.join("out/src/App.jsx")).unwrap(), "hello");
        std::fs::remove_dir_all(&base).unwrap();
    }
}
