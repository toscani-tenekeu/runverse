//! Disks of database sidecars (port of `api/src/db/disk.ts`): a sized loop image per engine
//! (`RV_DB_DISK=loop`, the default) or a Docker volume (`volume`).
#![allow(unused_variables)]

use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiskMode {
    Loop,
    Volume,
}

pub fn mode() -> DiskMode {
    if std::env::var("RV_DB_DISK").as_deref() == Ok("volume") { DiskMode::Volume } else { DiskMode::Loop }
}

/// The container mount for disk `name` at `target` (Docker `Mounts` entry).
pub fn mount_for(name: &str, target: &str) -> serde_json::Value {
    todo!("port of db/disk.ts:mountFor")
}

pub async fn ensure(app: &AppState, name: &str, size_mb: f64) -> anyhow::Result<()> {
    todo!("port of db/disk.ts:ensure")
}

pub async fn grow(app: &AppState, name: &str, size_mb: f64) -> anyhow::Result<()> {
    todo!("port of db/disk.ts:grow")
}

pub async fn release(app: &AppState, name: &str) -> anyhow::Result<()> {
    todo!("port of db/disk.ts:release")
}

pub async fn destroy(app: &AppState, name: &str) -> anyhow::Result<()> {
    todo!("port of db/disk.ts:destroy")
}

/// Used and total MB from `df` output.
pub fn usage_from_df(output: &str) -> Option<(f64, f64)> {
    todo!("port of db/disk.ts:usageFromDf")
}

pub async fn destroy_workspace(app: &AppState, ws: &str) -> anyhow::Result<Vec<String>> {
    todo!("port of db/disk.ts:destroyWorkspace")
}

pub async fn workspaces_with_disks(app: &AppState) -> anyhow::Result<Vec<String>> {
    todo!("port of db/disk.ts:workspacesWithDisks")
}
