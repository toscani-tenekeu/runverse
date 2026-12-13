//! One SQL session over MariaDB, PostgreSQL or SQLite (port of `api/src/db/sql-session.ts`).
#![allow(unused_variables)]

use std::sync::LazyLock;

use serde::Serialize;
use serde_json::Value;

use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Dialect {
    Mysql,
    Postgres,
    Sqlite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqlEngine {
    Mariadb,
    Postgres,
    Sqlite,
}

pub fn dialect_of(e: SqlEngine) -> Dialect {
    match e {
        SqlEngine::Mariadb => Dialect::Mysql,
        SqlEngine::Postgres => Dialect::Postgres,
        SqlEngine::Sqlite => Dialect::Sqlite,
    }
}

/// The result of one statement, as the panel shows it.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    pub affected: Option<i64>,
    pub truncated: bool,
    pub statement: String,
    pub duration_ms: f64,
}

/// `RV_DB_MAX_ROWS` (5000).
pub static MAX_ROWS: LazyLock<usize> = LazyLock::new(|| crate::config::env_number("RV_DB_MAX_ROWS", 5000.0).max(0.0) as usize);

/// An open session (the connection behind it is the group's to define).
#[async_trait::async_trait]
pub trait Session: Send {
    fn dialect(&self) -> Dialect;
    /// Runs one statement with parameters, keeping at most `limit` rows.
    async fn run(&mut self, sql: &str, params: &[Value], limit: usize) -> anyhow::Result<QueryResult>;
    async fn close(&mut self) -> anyhow::Result<()>;
}

/// A cell value as JSON (dates as ISO strings, binary as `{ $binary }`, …).
pub fn cell(v: Value) -> Value {
    todo!("port of db/sql-session.ts:cell")
}

pub async fn open_session(app: &AppState, engine: SqlEngine, ws: &str, db: &str, timeout: Option<std::time::Duration>) -> anyhow::Result<Box<dyn Session>> {
    todo!("port of db/sql-session.ts:openSession")
}

pub fn split_statements(sql: &str, dialect: Dialect) -> Vec<String> {
    todo!("port of db/sql-session.ts:splitStatements")
}

/// Runs a script statement by statement: `{ results, error, statements }`.
pub async fn run_script(s: &mut dyn Session, sql: &str, limit: usize) -> anyhow::Result<Value> {
    todo!("port of db/sql-session.ts:runScript")
}
