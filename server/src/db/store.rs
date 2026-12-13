//! Which engines each workspace has, with their generated passwords (port of `api/src/db/store.ts`),
//! in `$DATA_DIR/databases.db`.

use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::{Connection, OptionalExtension, Row, params};

use super::engines::EngineId;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DbRecord {
    pub ws: String,
    pub engine: EngineId,
    pub password: String,
    pub root_password: String,
    pub disk_mb: i64,
    pub created_at: i64,
}

const ORDER: &str = "CASE engine WHEN 'mariadb' THEN 1 WHEN 'postgres' THEN 2 WHEN 'mongo' THEN 3 WHEN 'redis' THEN 4 ELSE 5 END";

#[derive(Clone)]
pub struct DbStore {
    conn: Arc<Mutex<Connection>>,
}

fn row(r: &Row<'_>) -> rusqlite::Result<Option<DbRecord>> {
    let engine: String = r.get("engine")?;
    let Some(engine) = EngineId::parse(&engine) else { return Ok(None) };
    Ok(Some(DbRecord {
        ws: r.get("ws")?,
        engine,
        password: r.get("password")?,
        root_password: r.get("root_password")?,
        disk_mb: r.get("disk_mb")?,
        created_at: r.get("created_at")?,
    }))
}

impl DbStore {
    pub fn open(data_dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(data_dir)?;
        Self::from_connection(Connection::open(data_dir.join("databases.db"))?)
    }

    pub fn in_memory() -> anyhow::Result<Self> {
        Self::from_connection(Connection::open_in_memory()?)
    }

    fn from_connection(conn: Connection) -> anyhow::Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS workspace_dbs (
  ws TEXT NOT NULL,
  engine TEXT NOT NULL,
  password TEXT NOT NULL,
  root_password TEXT NOT NULL,
  disk_mb INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (ws, engine)
)",
        )?;
        Ok(DbStore { conn: Arc::new(Mutex::new(conn)) })
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        f(&self.conn.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// The engines of a workspace, in panel order.
    pub fn records(&self, ws: &str) -> rusqlite::Result<Vec<DbRecord>> {
        self.with(|c| {
            let mut st = c.prepare(&format!("SELECT * FROM workspace_dbs WHERE ws = ? ORDER BY {ORDER}"))?;
            let rows = st.query_map([ws], row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows.into_iter().flatten().collect())
        })
    }

    pub fn record(&self, ws: &str, engine: EngineId) -> rusqlite::Result<Option<DbRecord>> {
        self.with(|c| c.query_row("SELECT * FROM workspace_dbs WHERE ws = ? AND engine = ?", params![ws, engine.as_str()], row).optional().map(Option::flatten))
    }

    pub fn add_record(&self, r: &DbRecord) -> rusqlite::Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO workspace_dbs (ws, engine, password, root_password, disk_mb, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                params![r.ws, r.engine.as_str(), r.password, r.root_password, r.disk_mb, r.created_at],
            )
            .map(|_| ())
        })
    }

    pub fn remove_record(&self, ws: &str, engine: EngineId) -> rusqlite::Result<()> {
        self.with(|c| c.execute("DELETE FROM workspace_dbs WHERE ws = ? AND engine = ?", params![ws, engine.as_str()]).map(|_| ()))
    }

    pub fn all_workspaces(&self) -> rusqlite::Result<Vec<String>> {
        self.with(|c| c.prepare("SELECT DISTINCT ws FROM workspace_dbs")?.query_map([], |r| r.get(0))?.collect())
    }

    pub fn remove_all_records(&self, ws: &str) -> rusqlite::Result<usize> {
        self.with(|c| c.execute("DELETE FROM workspace_dbs WHERE ws = ?", [ws]))
    }

    pub fn set_disk_mb(&self, ws: &str, engine: EngineId, mb: i64) -> rusqlite::Result<()> {
        self.with(|c| c.execute("UPDATE workspace_dbs SET disk_mb = ? WHERE ws = ? AND engine = ?", params![mb, ws, engine.as_str()]).map(|_| ()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_in_panel_order() {
        let s = DbStore::in_memory().unwrap();
        for e in [EngineId::Redis, EngineId::Mariadb] {
            s.add_record(&DbRecord { ws: "w".into(), engine: e, password: "p".into(), root_password: "r".into(), disk_mb: 512, created_at: 1 }).unwrap();
        }
        let list = s.records("w").unwrap();
        assert_eq!(list.iter().map(|r| r.engine).collect::<Vec<_>>(), vec![EngineId::Mariadb, EngineId::Redis]);
        s.set_disk_mb("w", EngineId::Redis, 1024).unwrap();
        assert_eq!(s.record("w", EngineId::Redis).unwrap().unwrap().disk_mb, 1024);
        assert_eq!(s.all_workspaces().unwrap(), vec!["w".to_string()]);
        assert_eq!(s.remove_all_records("w").unwrap(), 2);
    }
}
