//! Disks of database sidecars (port of `api/src/db/disk.ts`), with a hard size cap.
//!
//! Docker volumes have no size limit on ext4 hosts, so by default (`RV_DB_DISK=loop`) each sidecar gets a
//! file-backed ext4 image on the host (`RV_DB_DISK_DIR`, default /var/lib/runverse/db-disks), loop-mounted
//! while the database runs. A full disk makes the database refuse writes instead of filling the server.
//! `RV_DB_DISK=volume` uses plain named volumes instead (no cap), for hosts without loop devices.
//! The host commands run through a short-lived privileged helper container that enters the host's mount
//! namespace (the only processes are inside containers, as in the TypeScript).

use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde_json::json;

use super::docker;
use super::errors::DbError;
use crate::config::{env_str, js_fmt, js_number, js_round};
use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiskMode {
    Loop,
    Volume,
}

/// `MODE`: `RV_DB_DISK=volume`, else loop images.
pub fn mode() -> DiskMode {
    if std::env::var("RV_DB_DISK").as_deref() == Ok("volume") { DiskMode::Volume } else { DiskMode::Loop }
}

fn dir() -> String {
    env_str("RV_DB_DISK_DIR", "/var/lib/runverse/db-disks")
}

fn helper() -> String {
    env_str("RV_DB_HELPER_IMAGE", "alpine:3.20")
}

/// Single-quotes a string for `sh`.
fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// (image, mount point) of disk `name`.
fn paths(name: &str) -> (String, String) {
    let dir = dir();
    (format!("{dir}/{name}.img"), format!("{dir}/mnt/{name}"))
}

/// `Math.round(sizeMb)` as the shell sees it.
fn mb(size_mb: f64) -> String {
    js_fmt(js_round(size_mb))
}

/// Runs a script on the host (in its mount namespace) through the helper container.
async fn on_host(app: &AppState, name: &str, script: &str) -> anyhow::Result<String> {
    let image = helper();
    if !docker::image_exists(app, &image).await? {
        docker::pull(app, &image).await?;
    }
    let spec = json!({
        "Image": image,
        "Cmd": ["nsenter", "-t", "1", "-m", "--", "sh", "-c", format!("set -e\n{script}")],
        "Labels": { "runverse.role": "db-disk-helper" },
        "HostConfig": { "Privileged": true, "PidMode": "host", "NetworkMode": "none" },
    });
    let (code, output) = docker::run_once(app, &format!("rvdb-disk-{name}"), &spec, Duration::from_secs(120)).await?;
    if code != 0 {
        // (`pop()` of a split never gives undefined, so the TS's `?? exit` fallback never shows.)
        let last = output.trim().split('\n').next_back().unwrap_or_default().to_string();
        return Err(DbError::new(format!("Could not prepare the database disk: {last}"), 500).into());
    }
    Ok(output)
}

/// The container mount for disk `name` at `target` (Docker `Mounts` entry): the bind-mounted loop image, or
/// the volume `<name>-data`.
pub fn mount_for(name: &str, target: &str) -> serde_json::Value {
    match mode() {
        DiskMode::Volume => json!({ "Type": "volume", "Source": format!("{name}-data"), "Target": target }),
        DiskMode::Loop => json!({ "Type": "bind", "Source": format!("{}/data", paths(name).1), "Target": target }),
    }
}

/// Creates the image the first time, then makes sure it is mounted.
pub async fn ensure(app: &AppState, name: &str, size_mb: f64) -> anyhow::Result<()> {
    if mode() == DiskMode::Volume {
        return Ok(());
    }
    let (img, mnt) = paths(name);
    let (img, mnt) = (q(&img), q(&mnt));
    let size = mb(size_mb);
    let script = [
        format!("mkdir -p {mnt}"),
        format!("if [ ! -f {img} ]; then truncate -s {size}M {img}; mkfs.ext4 -q -F -m 0 -L rvdb {img}; fi"),
        format!("mountpoint -q {mnt} || mount -o loop,nodev,nosuid {img} {mnt}"),
        format!("mkdir -p {mnt}/data"),
    ]
    .join("\n");
    on_host(app, name, &script).await.map(|_| ())
}

/// Makes a stopped database's disk bigger (ext4 grows offline; it never shrinks).
pub async fn grow(app: &AppState, name: &str, size_mb: f64) -> anyhow::Result<()> {
    if mode() == DiskMode::Volume {
        return Ok(());
    }
    let (img, mnt) = paths(name);
    let (img, mnt) = (q(&img), q(&mnt));
    let size = mb(size_mb);
    let script = [
        format!("[ -f {img} ] || exit 0"),
        format!("want=$(({size} * 1048576))"),
        format!("[ \"$(stat -c %s {img})\" -lt \"$want\" ] || exit 0"),
        format!("if mountpoint -q {mnt}; then umount {mnt}; fi"),
        format!("truncate -s {size}M {img}"),
        format!("e2fsck -f -y {img} >/dev/null 2>&1 || true"),
        format!("resize2fs {img} >/dev/null 2>&1"),
    ]
    .join("\n");
    on_host(app, name, &script).await.map(|_| ())
}

/// Unmounts (the database must be stopped). Keeps the data.
pub async fn release(app: &AppState, name: &str) -> anyhow::Result<()> {
    if mode() == DiskMode::Volume {
        return Ok(());
    }
    let mnt = q(&paths(name).1);
    on_host(app, name, &format!("if mountpoint -q {mnt}; then umount {mnt} || umount -l {mnt}; fi")).await.map(|_| ())
}

/// Deletes the data for good.
pub async fn destroy(app: &AppState, name: &str) -> anyhow::Result<()> {
    if mode() == DiskMode::Volume {
        return docker::remove_volume(app, &format!("{name}-data")).await;
    }
    let (img, mnt) = paths(name);
    let (img, mnt) = (q(&img), q(&mnt));
    let script = [
        format!("if mountpoint -q {mnt}; then umount {mnt} || umount -l {mnt}; fi"),
        format!("rm -f {img}"),
        format!("rmdir {mnt} 2>/dev/null || true"),
    ]
    .join("\n");
    on_host(app, name, &script).await.map(|_| ())
}

/// Used and total MB of a mounted disk, from `df -k <dir>` run inside the database container: `(used, size)`.
pub fn usage_from_df(output: &str) -> Option<(f64, f64)> {
    let line = output.trim().split('\n').next_back()?;
    let cols: Vec<&str> = line.split_whitespace().collect();
    if cols.len() < 4 {
        return None;
    }
    let (size, used) = (js_number(cols[1]), js_number(cols[2]));
    (size.is_finite() && used.is_finite()).then(|| (js_round(used / 1024.0), js_round(size / 1024.0)))
}

static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9]{8}$").expect("id regex"));
static DISK_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^rvw-([a-z0-9]{8})-[a-z]+(\.img|-data)?$").expect("disk regex"));

/// Deletes every database disk of a workspace (images and mount points, whatever engines it had), in one
/// helper run. Safe to call again. Returns what it removed.
pub async fn destroy_workspace(app: &AppState, ws: &str) -> anyhow::Result<Vec<String>> {
    if !ID.is_match(ws) {
        return Ok(Vec::new());
    }
    if mode() == DiskMode::Volume {
        let own = Regex::new(&format!(r"^rvw-{ws}-[a-z]+-data$"))?;
        let mut removed = Vec::new();
        for v in docker::list_volumes(app, &format!("rvw-{ws}-")).await? {
            if !own.is_match(&v) {
                continue;
            }
            docker::remove_volume(app, &v).await?;
            removed.push(format!("volume {v}"));
        }
        return Ok(removed);
    }
    let dir = q(&dir());
    let script = [
        format!("for m in {dir}/mnt/rvw-{ws}-*; do [ -e \"$m\" ] || continue"),
        "  if mountpoint -q \"$m\"; then umount \"$m\" || umount -l \"$m\"; echo \"unmounted $m\"; fi".to_string(),
        "  rmdir \"$m\" 2>/dev/null || rm -rf \"$m\"; echo \"removed $m\"".to_string(),
        "done".to_string(),
        format!("for f in {dir}/rvw-{ws}-*.img; do [ -e \"$f\" ] || continue; rm -f \"$f\"; echo \"removed $f\"; done"),
    ]
    .join("\n");
    let out = on_host(app, &format!("rvw-{ws}-all"), &script).await?;
    Ok(out.split('\n').map(str::trim).filter(|l| l.starts_with("unmounted ") || l.starts_with("removed ")).map(String::from).collect())
}

/// Workspace ids that have database disks (images, mount points or volumes) on this host.
pub async fn workspaces_with_disks(app: &AppState) -> anyhow::Result<Vec<String>> {
    let names: Vec<String> = if mode() == DiskMode::Volume {
        docker::list_volumes(app, "rvw-").await?
    } else {
        let dir = q(&dir());
        on_host(app, "list", &format!("mkdir -p {dir}/mnt; ls -1 {dir} {dir}/mnt")).await?.split('\n').map(|l| l.trim().to_string()).collect()
    };
    Ok(workspace_ids(&names))
}

/// The distinct workspace ids in disk names, in first-seen order.
fn workspace_ids(names: &[String]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for n in names {
        if let Some(m) = DISK_NAME.captures(n)
            && !ids.iter().any(|i| i == &m[1])
        {
            ids.push(m[1].to_string());
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn df_output() {
        let out = "Filesystem     1K-blocks  Used Available Use% Mounted on\n/dev/loop3        499656 26012    469548   6% /var/lib/mysql\n";
        assert_eq!(usage_from_df(out), Some((25.0, 488.0)));
        assert_eq!(usage_from_df("garbage"), None);
        assert_eq!(usage_from_df("a b c"), None);
        assert_eq!(usage_from_df("x y 12 z"), None);
    }

    #[test]
    fn quoting_and_names() {
        assert_eq!(q("it's"), r"'it'\''s'");
        let names: Vec<String> =
            ["rvw-abcd1234-mariadb.img", "rvw-abcd1234-redis", "rvw-zzzz9999-mongo-data", "mnt", "rvw-short-x.img", "rvw-abcd1234-mongo.img"].map(String::from).to_vec();
        assert_eq!(workspace_ids(&names), vec!["abcd1234".to_string(), "zzzz9999".to_string()]);
        assert_eq!(mb(511.5), "512");
    }

    #[test]
    fn mounts() {
        // RV_DB_DISK is unset in tests: loop images.
        if mode() == DiskMode::Loop {
            assert_eq!(mount_for("rvw-a-redis", "/data")["Type"], "bind");
            assert!(mount_for("rvw-a-redis", "/data")["Source"].as_str().unwrap().ends_with("/mnt/rvw-a-redis/data"));
        }
    }
}
