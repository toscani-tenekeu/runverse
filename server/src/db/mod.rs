//! Databases inside each workspace (port of `api/src/db/`): sidecar containers (MariaDB, PostgreSQL,
//! MongoDB, Redis) on the workspace network, plus SQLite files in the project. Owner group: **databases**.
//!
//! For the workspace group (the TS `db/index.ts` contract):
//! - when a workspace opens: `start_dbs(app, id).await`; from the idle reaper: `stop_dbs(app, id).await`;
//! - when a workspace is deleted: `delete_dbs(app, id).await`; startup sweep: `sweep_dbs(app, exists, ours).await`;
//! - file access: `app.db.set_workspace_files(Arc<dyn WorkspaceFiles>)`.
pub mod clients;
pub mod commands;
pub mod disk;
pub mod docker;
pub mod engines;
pub mod errors;
pub mod files;
pub mod manager;
pub mod mock;
pub mod mongo;
pub mod redis;
pub mod routes;
pub mod samples;
pub mod sql_ops;
pub mod sql_session;
pub mod store;
pub mod tar;

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use crate::config::Config;
use crate::state::AppState;

pub use errors::DbError;
pub use files::WorkspaceFiles;
pub use manager::{ensure_network, reconnect_running, start_dbs, stop_dbs};
pub use routes::router;

/// The databases group's state, held in `AppState::db`. Add fields here (this file is the group's own).
pub struct State {
    /// `$DATA_DIR/databases.db`: which engines each workspace has.
    pub store: store::DbStore,
    files: OnceLock<Arc<dyn WorkspaceFiles>>,
    /// Open clients per workspace and engine.
    pub clients: clients::Clients,
    /// Lifecycle locks, jobs and errors of the sidecars.
    pub manager: manager::ManagerState,
}

impl State {
    /// Opens `$DATA_DIR/databases.db` (creating `workspace_dbs`), as db/store.ts did on import.
    pub fn new(config: &Config, _store: &crate::store::Store) -> anyhow::Result<Self> {
        Ok(State { store: store::DbStore::open(&config.data_dir)?, files: OnceLock::new(), clients: clients::Clients::default(), manager: manager::ManagerState::default() })
    }

    /// `setWorkspaceFiles`: the workspace group plugs in its file access (once, at init).
    pub fn set_workspace_files(&self, files: Arc<dyn WorkspaceFiles>) {
        let _ = self.files.set(files);
    }

    /// The workspace group's file access, or the built-in one (`RV_WS_FILES_DIR`, or Docker's archive API).
    pub fn files(&self) -> Arc<dyn WorkspaceFiles> {
        match self.files.get() {
            Some(f) => f.clone(),
            None => files::builtin(),
        }
    }
}

/// Removes every database of a workspace and its data (the workspace is being deleted): its sidecars, their
/// disk images and mounts (or volumes) and its records. Safe to call again: it also removes what an earlier,
/// interrupted attempt left. Returns what it removed; errors if something could not be removed.
pub async fn delete_dbs(app: &AppState, id: &str) -> anyhow::Result<Vec<String>> {
    let mut removed = Vec::new();
    clients::close_clients(app, id, None).await;
    // No need to update the workspace's connection files (.env, env.sh) or SQLite file: its files are deleted too.
    for r in app.db.store.records(id)? {
        removed.push(format!("database {}", r.engine.as_str()));
    }
    for c in docker::list(app, &[format!("runverse.workspace={id}"), "runverse.db=1".to_string()]).await? {
        let Some(name) = c.names.first().map(|n| n.strip_prefix('/').unwrap_or(n).to_string()) else { continue };
        if !name.is_empty() {
            docker::remove(app, &name).await?;
            removed.push(format!("container {name}"));
        }
    }
    removed.extend(disk::destroy_workspace(app, id).await?);
    app.db.store.remove_all_records(id)?;
    manager::forget(app, id);
    Ok(removed)
}

/// Startup sweep: database sidecars, disks and records of workspaces that no longer exist. `exists`: is a
/// workspace id still one of ours; `ours`: does a sidecar (labels, workspace id) belong to this install.
pub async fn sweep_dbs(
    app: &AppState,
    exists: &(dyn Fn(&str) -> bool + Send + Sync),
    ours: &(dyn Fn(&HashMap<String, String>, &str) -> bool + Send + Sync),
) -> anyhow::Result<Vec<String>> {
    let mut removed = Vec::new();
    let mut dead: Vec<String> = Vec::new();
    let add = |dead: &mut Vec<String>, ws: &str| {
        if !dead.iter().any(|d| d == ws) {
            dead.push(ws.to_string());
        }
    };
    // Workspaces with a sidecar, of any install sharing this Docker.
    let mut any_container: Vec<String> = Vec::new();
    for c in docker::list(app, &["runverse.db=1".to_string()]).await? {
        let Some(ws) = c.labels.get("runverse.workspace").filter(|w| !w.is_empty()) else { continue };
        if !any_container.contains(ws) {
            any_container.push(ws.clone());
        }
        if ours(&c.labels, ws) && !exists(ws) {
            add(&mut dead, ws);
        }
    }
    for ws in app.db.store.all_workspaces()? {
        if !exists(&ws) {
            add(&mut dead, &ws);
        }
    }
    // Disks without a sidecar (of any install) and without a workspace: left by an interrupted delete.
    for ws in disk::workspaces_with_disks(app).await? {
        if !exists(&ws) && !any_container.contains(&ws) {
            add(&mut dead, &ws);
        }
    }
    for ws in dead {
        removed.extend(delete_dbs(app, &ws).await?.into_iter().map(|x| format!("{ws}: {x}")));
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Mutex;

    use super::engines::{EngineId, MARK_START, SQLITE_FILE};
    use super::*;

    /// File access with no local path, kept in memory (the "through the container" case).
    #[derive(Default)]
    struct MemFiles(Mutex<HashMap<String, Vec<u8>>>);

    #[async_trait::async_trait]
    impl WorkspaceFiles for MemFiles {
        async fn read(&self, id: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>> {
            Ok(self.0.lock().unwrap().get(&format!("{id}/{path}")).cloned())
        }
        async fn write(&self, id: &str, path: &str, data: Vec<u8>, _mode: u32) -> anyhow::Result<()> {
            self.0.lock().unwrap().insert(format!("{id}/{path}"), data);
            Ok(())
        }
        async fn list(&self, id: &str, dir: &str) -> anyhow::Result<Vec<String>> {
            let prefix = format!("{id}/{dir}/");
            Ok(self.0.lock().unwrap().keys().filter_map(|k| k.strip_prefix(&prefix)).filter(|n| !n.contains('/')).map(String::from).collect())
        }
        async fn remove(&self, id: &str, path: &str) -> anyhow::Result<()> {
            self.0.lock().unwrap().remove(&format!("{id}/{path}"));
            Ok(())
        }
    }

    /// File access on a folder, with local paths (SQLite works in place).
    struct LocalFiles(PathBuf);

    #[async_trait::async_trait]
    impl WorkspaceFiles for LocalFiles {
        async fn read(&self, id: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>> {
            Ok(std::fs::read(self.0.join(id).join(path)).ok())
        }
        async fn write(&self, id: &str, path: &str, data: Vec<u8>, _mode: u32) -> anyhow::Result<()> {
            let p = self.0.join(id).join(path);
            std::fs::create_dir_all(p.parent().unwrap())?;
            Ok(std::fs::write(p, data)?)
        }
        async fn list(&self, id: &str, dir: &str) -> anyhow::Result<Vec<String>> {
            Ok(std::fs::read_dir(self.0.join(id).join(dir)).map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default())
        }
        async fn remove(&self, id: &str, path: &str) -> anyhow::Result<()> {
            let _ = std::fs::remove_file(self.0.join(id).join(path));
            Ok(())
        }
        fn local_path(&self, id: &str, path: &str) -> Option<PathBuf> {
            Some(self.0.join(id).join(path))
        }
    }

    fn temp_dir() -> PathBuf {
        std::env::temp_dir().join(format!("rv-dbtest-{}", crate::util::random_hex(8)))
    }

    fn app_with(files: Arc<dyn WorkspaceFiles>) -> (AppState, PathBuf) {
        let dir = temp_dir();
        let app = AppState::new(Config::for_tests(dir.clone())).unwrap();
        app.db.set_workspace_files(files);
        (app, dir)
    }

    #[tokio::test]
    async fn sqlite_through_a_copy() {
        let mem = Arc::new(MemFiles::default());
        let (app, dir) = app_with(mem.clone());
        let ws = "abcd1234";
        manager::add_engine(&app, ws, EngineId::Sqlite).await.unwrap();
        let e = manager::add_engine(&app, ws, EngineId::Sqlite).await.unwrap_err();
        assert_eq!(e.downcast_ref::<DbError>().unwrap().status, 409);
        assert!(mem.read(ws, SQLITE_FILE).await.unwrap().unwrap().starts_with(b"SQLite format 3"));
        let env = String::from_utf8(mem.read(ws, ".runverse/env.sh").await.unwrap().unwrap()).unwrap();
        assert!(env.contains("export DB_CONNECTION='sqlite'"));

        // Writes go back through save().
        let mut f = clients::sqlite_open_file(&app, ws, "").await.unwrap();
        assert!(f.is_copy());
        f.conn().execute_batch("CREATE TABLE t (x); INSERT INTO t VALUES (42)").unwrap();
        f.save().await.unwrap();
        f.close().await.unwrap();
        let conn = clients::sqlite_open(&app, ws, "database.sqlite").await.unwrap();
        let x: i64 = conn.query_row("SELECT x FROM t", [], |r| r.get(0)).unwrap();
        assert_eq!(x, 42);
        // The bare connection on a copy refuses writes instead of losing them.
        assert!(conn.execute("INSERT INTO t VALUES (1)", []).is_err());
        assert_eq!(clients::sqlite_files(&app, ws).await.unwrap(), vec!["database.sqlite".to_string()]);
        let e = clients::sqlite_open_file(&app, ws, "nope.db").await.err().unwrap();
        assert_eq!(e.downcast_ref::<DbError>().unwrap().status, 404);
        let e = clients::sqlite_open_file(&app, ws, "x.txt").await.err().unwrap();
        assert_eq!(e.downcast_ref::<DbError>().unwrap().status, 400);

        // The panel and the .env file.
        let o = manager::overview(&app, ws).await.unwrap();
        assert_eq!(o["engines"][0]["status"], "running");
        assert_eq!(
            o["engines"][0].as_object().unwrap().keys().cloned().collect::<Vec<_>>(),
            ["engine", "name", "status", "info", "createdAt"]
        );
        mem.write(ws, ".env", b"APP=1\n# DB_CONNECTION=mysql\n".to_vec(), 0o644).await.unwrap();
        let next = manager::apply_dotenv(&app, ws, ".env").await.unwrap();
        let next = next.as_str().unwrap();
        assert!(next.starts_with("APP=1\nDB_CONNECTION=sqlite\n"));
        assert!(next.contains(MARK_START));
        assert!(manager::apply_dotenv(&app, ws, "../x").await.is_err());
        assert!(manager::apply_dotenv(&app, ws, "/etc/passwd").await.is_err());

        manager::remove_engine(&app, ws, EngineId::Sqlite).await.unwrap();
        assert!(mem.read(ws, SQLITE_FILE).await.unwrap().is_none());
        let e = manager::remove_engine(&app, ws, EngineId::Sqlite).await.unwrap_err();
        assert_eq!(e.to_string(), "This workspace has no SQLite database.");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sqlite_in_place() {
        let root = temp_dir();
        let (app, dir) = app_with(Arc::new(LocalFiles(root.clone())));
        let ws = "wxyz5678";
        let e = clients::sqlite_open_file(&app, ws, "").await.err().unwrap();
        assert_eq!(e.to_string(), "This workspace has no sqlite database. Add it first.");
        manager::add_engine(&app, ws, EngineId::Sqlite).await.unwrap();
        let conn = clients::sqlite_open(&app, ws, "").await.unwrap();
        conn.execute_batch("CREATE TABLE t (x)").unwrap();
        drop(conn);
        let check = rusqlite::Connection::open(root.join(ws).join(SQLITE_FILE)).unwrap();
        let n: i64 = check.query_row("SELECT count(*) FROM sqlite_master WHERE name = 't'", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        // Deleting the workspace's databases (no Docker here: the record goes, nothing else to remove).
        let removed = async {
            let mut removed = Vec::new();
            for r in app.db.store.records(ws)? {
                removed.push(format!("database {}", r.engine.as_str()));
            }
            app.db.store.remove_all_records(ws)?;
            manager::forget(&app, ws);
            anyhow::Ok(removed)
        }
        .await
        .unwrap();
        assert_eq!(removed, vec!["database sqlite".to_string()]);
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(dir);
    }
}
