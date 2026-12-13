//! Files of a workspace, read and written straight from disk (port of `api/src/workspace/files.ts`).
//! Every path from the browser is relative to the project folder; names are checked, symlinks are not
//! followed out of the project, and every opened file is checked again through /proc/self/fd.
#![allow(unused_variables)]

use serde::Serialize;

/// A file-system error with the status the route answers (`{ message }`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct FsError {
    pub status: u16,
    pub message: String,
}

impl FsError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        FsError { status, message: message.into() }
    }
}

/// The editor opens files up to 5 MB.
pub const MAX_READ: u64 = 5 * 1024 * 1024;
/// Per folder listing.
pub const MAX_ENTRIES: usize = 3000;
/// Folders that are big and generated: listed only when opened, skipped by "download as zip".
pub const HEAVY: &[&str] = &["node_modules", "vendor", ".venv", "venv", "__pycache__", ".git", ".next", "dist", "build", ".cache", "target", ".svelte-kit", ".nuxt"];
pub const ZIP_SKIP: &[&str] = &["node_modules", "vendor", ".venv", "venv", "__pycache__", ".next", ".cache", ".svelte-kit", ".nuxt"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryType {
    Dir,
    File,
    Link,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Entry {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: EntryType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heavy: Option<bool>,
}

/// The body of GET /tree.
#[derive(Debug, Clone, Serialize)]
pub struct Listing {
    pub entries: Vec<Entry>,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct FileContent {
    pub content: Vec<u8>,
    pub size: u64,
    pub binary: bool,
    /// Modification time, ms since the epoch.
    pub mtime: f64,
}

/// Normalizes a path from the browser ("" is the project folder). Err 400 "Invalid path.".
pub fn clean(path: Option<&str>) -> Result<String, FsError> {
    todo!("port of workspace/files.ts:clean")
}

pub async fn list(id: &str, rel: &str) -> Result<Listing, FsError> {
    todo!("port of workspace/files.ts:list")
}

pub async fn read_file(id: &str, rel: &str) -> Result<FileContent, FsError> {
    todo!("port of workspace/files.ts:readFile")
}

/// Returns the new modification time (`{ mtime }`).
pub async fn write_file(id: &str, rel: &str, data: &[u8]) -> Result<f64, FsError> {
    todo!("port of workspace/files.ts:writeFile")
}

pub async fn make_dir(id: &str, rel: &str) -> Result<(), FsError> {
    todo!("port of workspace/files.ts:makeDir")
}

pub async fn move_path(id: &str, from: &str, to: &str) -> Result<(), FsError> {
    todo!("port of workspace/files.ts:move")
}

pub async fn remove(id: &str, rel: &str) -> Result<(), FsError> {
    todo!("port of workspace/files.ts:remove")
}

/// Streams a zip of `rel` (the whole project when empty) into `out`, skipping [`ZIP_SKIP`] folders.
pub async fn zip_to(id: &str, rel: &str, out: tokio::io::DuplexStream) -> anyhow::Result<()> {
    todo!("port of workspace/files.ts:zipTo")
}
