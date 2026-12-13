//! Reading and writing files in a workspace's /workspace folder (port of `api/src/db/files.ts`): env.sh,
//! .env, SQLite databases. The workspace group plugs in its own access with `app.db.set_workspace_files`;
//! the built-in one uses `RV_WS_FILES_DIR`, or Docker's archive API.
#![allow(unused_variables)]

use std::path::PathBuf;
use std::sync::Arc;

use crate::state::AppState;

/// File access to /workspace of a workspace. Implemented by the workspace group (straight from disk while
/// the workspace sleeps, through the container while it runs). Implementations hold what they need (a
/// `Docker` clone, paths), not an `AppState`, so there is no reference cycle.
#[async_trait::async_trait]
pub trait WorkspaceFiles: Send + Sync + 'static {
    /// Contents of /workspace/<path>, or None when there is no such file.
    async fn read(&self, id: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>>;
    /// Creates or replaces /workspace/<path> (parent folders are created). `mode`: e.g. 0o644.
    async fn write(&self, id: &str, path: &str, data: Vec<u8>, mode: u32) -> anyhow::Result<()>;
    /// File names directly inside /workspace/<dir> (empty when the folder does not exist).
    async fn list(&self, id: &str, dir: &str) -> anyhow::Result<Vec<String>>;
    async fn remove(&self, id: &str, path: &str) -> anyhow::Result<()>;
    /// A path the API can open directly (SQLite then works on the file in place), if there is one.
    fn local_path(&self, id: &str, path: &str) -> Option<PathBuf> {
        None
    }
}

/// The built-in access (`RV_WS_FILES_DIR`, else Docker's archive API on the workspace or a holder container).
pub fn builtin() -> Arc<dyn WorkspaceFiles> {
    todo!("port of db/files.ts: the built-in WorkspaceFiles")
}

/// Removes the never-started holder container of a workspace, if any.
pub async fn drop_holder(app: &AppState, id: &str) {
    todo!("port of db/files.ts:dropHolder")
}
