//! Docker calls of the databases group (port of `api/src/db/docker.ts`), on top of the shared client
//! `app.workspace.docker` (crate::workspace::docker::Docker).
#![allow(unused_variables)]

use std::collections::HashMap;
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;

use crate::state::AppState;

#[derive(Debug, Clone, Deserialize)]
pub struct ContainerInfo {
    #[serde(rename = "Id")]
    pub id: String,
    #[serde(rename = "State")]
    pub state: Value,
    #[serde(rename = "Config", default)]
    pub config: Value,
    #[serde(rename = "HostConfig", default)]
    pub host_config: Value,
    #[serde(rename = "NetworkSettings", default)]
    pub network_settings: Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ContainerSummary {
    #[serde(rename = "Names", default)]
    pub names: Vec<String>,
    #[serde(rename = "State", default)]
    pub state: String,
    #[serde(rename = "Labels", default)]
    pub labels: HashMap<String, String>,
}

pub async fn available(app: &AppState) -> bool {
    todo!("port of db/docker.ts:available")
}
pub async fn inspect(app: &AppState, name: &str) -> anyhow::Result<Option<ContainerInfo>> {
    todo!("port of db/docker.ts:inspect")
}
pub async fn create_container(app: &AppState, name: &str, spec: &Value) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:createContainer")
}
pub async fn start(app: &AppState, name: &str) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:start")
}
pub async fn stop(app: &AppState, name: &str, seconds: u32) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:stop")
}
pub async fn update(app: &AppState, name: &str, body: &Value) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:update")
}
pub async fn remove(app: &AppState, name: &str) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:remove")
}
pub async fn wait(app: &AppState, name: &str, timeout: Duration) -> anyhow::Result<i64> {
    todo!("port of db/docker.ts:wait")
}
pub async fn logs(app: &AppState, name: &str) -> anyhow::Result<String> {
    todo!("port of db/docker.ts:logs")
}
/// (memory bytes, memory limit bytes, pids).
pub async fn stats(app: &AppState, name: &str) -> anyhow::Result<Option<(u64, u64, u64)>> {
    todo!("port of db/docker.ts:stats")
}
pub async fn list(app: &AppState, labels: &[String]) -> anyhow::Result<Vec<ContainerSummary>> {
    todo!("port of db/docker.ts:list")
}
pub async fn network_exists(app: &AppState, name: &str) -> anyhow::Result<bool> {
    todo!("port of db/docker.ts:networkExists")
}
pub async fn create_network(app: &AppState, name: &str, labels: &HashMap<String, String>) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:createNetwork")
}
pub async fn connect(app: &AppState, network: &str, container: &str) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:connect")
}
pub async fn disconnect(app: &AppState, network: &str, container: &str) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:disconnect")
}
pub async fn remove_volume(app: &AppState, name: &str) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:removeVolume")
}
pub async fn list_volumes(app: &AppState, name: &str) -> anyhow::Result<Vec<String>> {
    todo!("port of db/docker.ts:listVolumes")
}
pub async fn image_exists(app: &AppState, image: &str) -> anyhow::Result<bool> {
    todo!("port of db/docker.ts:imageExists")
}
pub async fn pull(app: &AppState, image: &str) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:pull")
}
pub async fn put_archive(app: &AppState, container: &str, dir: &str, tar: Vec<u8>) -> anyhow::Result<()> {
    todo!("port of db/docker.ts:putArchive")
}
pub async fn get_archive(app: &AppState, container: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>> {
    todo!("port of db/docker.ts:getArchive")
}
pub async fn exec(app: &AppState, name: &str, cmd: &[&str], timeout: Duration) -> anyhow::Result<String> {
    todo!("port of db/docker.ts:exec")
}
/// Runs a one-off container to completion: (exit code, output).
pub async fn run_once(app: &AppState, name: &str, spec: &Value, timeout: Duration) -> anyhow::Result<(i64, String)> {
    todo!("port of db/docker.ts:runOnce")
}
