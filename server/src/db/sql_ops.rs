//! Table browsing and editing over a SQL session (port of `api/src/db/sql-ops.ts`).
#![allow(unused_variables, clippy::too_many_arguments)]

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::sql_session::{Dialect, Session};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub primary: bool,
    pub auto_increment: bool,
    pub unique: bool,
    pub references: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Index {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub name: String,
    /// 'table' | 'view'.
    #[serde(rename = "type")]
    pub kind: String,
    pub rows: Option<i64>,
    pub size_bytes: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Filter {
    pub column: String,
    pub op: String,
    pub value: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDef {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub nullable: Option<bool>,
    pub default: Option<String>,
    pub primary: Option<bool>,
    pub auto_increment: Option<bool>,
    pub unique: Option<bool>,
}

/// One change of ALTER TABLE (`AlterOp`); the variants are the group's to define.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op")]
pub enum AlterOp {}

/// `RV_DB_MAX_EXPORT_ROWS` (200 000).
pub static MAX_EXPORT_ROWS: LazyLock<usize> = LazyLock::new(|| crate::config::env_number("RV_DB_MAX_EXPORT_ROWS", 200_000.0).max(0.0) as usize);

pub fn ident(d: Dialect, name: &str) -> String {
    todo!("port of db/sql-ops.ts:ident")
}
pub fn table_ref(d: Dialect, table: &str) -> String {
    todo!("port of db/sql-ops.ts:tableRef")
}
pub fn placeholder(d: Dialect, i: usize) -> String {
    if d == Dialect::Postgres { format!("${i}") } else { "?".into() }
}
pub async fn databases(s: &mut dyn Session, ws: &str) -> anyhow::Result<Vec<String>> {
    todo!("port of db/sql-ops.ts:databases")
}
pub async fn tables(s: &mut dyn Session, db: &str) -> anyhow::Result<Vec<TableInfo>> {
    todo!("port of db/sql-ops.ts:tables")
}
pub async fn columns(s: &mut dyn Session, db: &str, table: &str) -> anyhow::Result<Vec<Column>> {
    todo!("port of db/sql-ops.ts:columns")
}
pub async fn indexes(s: &mut dyn Session, db: &str, table: &str) -> anyhow::Result<Vec<Index>> {
    todo!("port of db/sql-ops.ts:indexes")
}
pub async fn schema(s: &mut dyn Session, ws: &str, db: &str) -> anyhow::Result<Value> {
    todo!("port of db/sql-ops.ts:schema")
}
/// A page of rows: `{ columns, rows, total, … }`.
pub async fn rows(s: &mut dyn Session, db: &str, table: &str, page: u64, size: u64, sort: Option<&str>, desc: bool, filters: &[Filter]) -> anyhow::Result<Value> {
    todo!("port of db/sql-ops.ts:rows")
}
pub async fn insert_row(s: &mut dyn Session, db: &str, table: &str, values: &Map<String, Value>) -> anyhow::Result<Value> {
    todo!("port of db/sql-ops.ts:insertRow")
}
pub async fn update_row(s: &mut dyn Session, db: &str, table: &str, key: &Map<String, Value>, values: &Map<String, Value>) -> anyhow::Result<Value> {
    todo!("port of db/sql-ops.ts:updateRow")
}
pub async fn delete_rows(s: &mut dyn Session, db: &str, table: &str, keys: &[Map<String, Value>]) -> anyhow::Result<Value> {
    todo!("port of db/sql-ops.ts:deleteRows")
}
pub fn create_table_sql(d: Dialect, name: &str, cols: &[ColumnDef]) -> anyhow::Result<String> {
    todo!("port of db/sql-ops.ts:createTableSql")
}
pub fn alter_sql(d: Dialect, table: &str, ops: &[AlterOp]) -> anyhow::Result<Vec<String>> {
    todo!("port of db/sql-ops.ts:alterSql")
}
/// (column names, rows) of a whole table, up to MAX_EXPORT_ROWS.
pub async fn all_rows(s: &mut dyn Session, table: &str) -> anyhow::Result<(Vec<String>, Vec<Vec<Value>>)> {
    todo!("port of db/sql-ops.ts:allRows")
}
pub fn to_csv(names: &[String], data: &[Vec<Value>]) -> String {
    todo!("port of db/sql-ops.ts:toCsv")
}
pub fn to_json(names: &[String], data: &[Vec<Value>]) -> String {
    todo!("port of db/sql-ops.ts:toJson")
}
pub async fn dump(s: &mut dyn Session, db: &str, only: Option<&[String]>) -> anyhow::Result<String> {
    todo!("port of db/sql-ops.ts:dump")
}
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    todo!("port of db/sql-ops.ts:parseCsv")
}
pub async fn import_csv(s: &mut dyn Session, db: &str, table: &str, text: &str, skip_auto: bool) -> anyhow::Result<Value> {
    todo!("port of db/sql-ops.ts:importCsv")
}
