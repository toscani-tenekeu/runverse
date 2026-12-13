//! The database engines a workspace can have, and how each sidecar is set up (port of `api/src/db/engines.ts`).
#![allow(unused_variables)]

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

use super::store::DbRecord;
use crate::config::env_num_or as num;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineId {
    Mariadb,
    Postgres,
    Mongo,
    Redis,
    Sqlite,
}

pub const ENGINES: [EngineId; 5] = [EngineId::Mariadb, EngineId::Postgres, EngineId::Mongo, EngineId::Redis, EngineId::Sqlite];

impl EngineId {
    /// `isEngine`.
    pub fn parse(v: &str) -> Option<Self> {
        ENGINES.into_iter().find(|e| e.as_str() == v)
    }
    pub fn as_str(self) -> &'static str {
        match self {
            EngineId::Mariadb => "mariadb",
            EngineId::Postgres => "postgres",
            EngineId::Mongo => "mongo",
            EngineId::Redis => "redis",
            EngineId::Sqlite => "sqlite",
        }
    }
    pub fn is_sql(self) -> bool {
        matches!(self, EngineId::Mariadb | EngineId::Postgres | EngineId::Sqlite)
    }
    /// A server engine runs as a sidecar container (all but SQLite).
    pub fn is_server(self) -> bool {
        self != EngineId::Sqlite
    }
    /// `NAMES`.
    pub fn name(self) -> &'static str {
        match self {
            EngineId::Mariadb => "MariaDB",
            EngineId::Postgres => "PostgreSQL",
            EngineId::Mongo => "MongoDB",
            EngineId::Redis => "Redis",
            EngineId::Sqlite => "SQLite",
        }
    }
}

pub const MB: u64 = 1024 * 1024;

/// Sidecar limits (`RV_DB_MEMORY_MB`, `RV_DB_CPUS`, `RV_DB_PIDS`, `RV_DB_DISK_MB`).
#[derive(Debug, Clone, PartialEq)]
pub struct DbLimits {
    pub memory_mb: f64,
    pub cpus: f64,
    pub pids: f64,
    pub disk_mb: f64,
}

pub static LIMITS: LazyLock<DbLimits> = LazyLock::new(|| DbLimits {
    memory_mb: num("RV_DB_MEMORY_MB", 256.0),
    cpus: num("RV_DB_CPUS", 0.5),
    pids: num("RV_DB_PIDS", 128.0),
    disk_mb: num("RV_DB_DISK_MB", 512.0),
});

/// Where the SQLite database lives, inside /workspace (Laravel's default path).
pub const SQLITE_DIR: &str = "database";
pub const SQLITE_FILE: &str = "database/database.sqlite";

/// How one server engine's sidecar is set up (`EngineDef`).
#[derive(Debug, Clone)]
pub struct EngineDef {
    pub id: EngineId,
    pub name: &'static str,
    /// Hostname on the workspace network, which is also what the app connects to.
    pub host: &'static str,
    pub port: u16,
    pub image: String,
    /// Data folder inside the container.
    pub data: &'static str,
    pub memory_mb: f64,
    pub user: &'static str,
    pub database: &'static str,
}

impl EngineDef {
    pub fn env(&self, r: &DbRecord) -> Vec<String> {
        todo!("port of db/engines.ts:DEFS[engine].env")
    }
    pub fn cmd(&self, r: &DbRecord) -> Option<Vec<String>> {
        todo!("port of db/engines.ts:DEFS[engine].cmd")
    }
}

/// `DEFS[engine]` for a server engine (None for SQLite).
pub fn def(engine: EngineId) -> Option<&'static EngineDef> {
    todo!("port of db/engines.ts:DEFS")
}

pub fn container_name(ws: &str, e: EngineId) -> String {
    format!("rvw-{ws}-{}", e.as_str())
}

pub fn network_name(ws: &str) -> String {
    format!("rvw-{ws}")
}

/// Connection details shown in the panel.
pub fn connection(r: &DbRecord) -> serde_json::Value {
    todo!("port of db/engines.ts:connection")
}

/// Environment variables the app gets for these databases.
pub fn env_vars(list: &[DbRecord]) -> Vec<(String, String)> {
    todo!("port of db/engines.ts:envVars")
}

pub const MARK_START: &str = "# >>> runverse databases (managed by the Databases panel)";
pub const MARK_END: &str = "# <<< runverse databases";

pub fn env_sh(list: &[DbRecord]) -> String {
    todo!("port of db/engines.ts:envSh")
}

pub fn dotenv_snippet(list: &[DbRecord]) -> String {
    todo!("port of db/engines.ts:dotenvSnippet")
}

pub fn merge_dotenv(current: &str, list: &[DbRecord]) -> String {
    todo!("port of db/engines.ts:mergeDotenv")
}
