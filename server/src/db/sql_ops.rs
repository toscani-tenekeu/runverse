//! Schema, rows, tables, export and import for the SQL engines, on top of a [`Session`] (port of
//! `api/src/db/sql-ops.ts`).

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde::ser::SerializeStruct;
use serde_json::{Map, Value, json};

use super::clients;
use super::errors::fail;
use super::sql_session::{Dialect, QueryResult, Session, exec, value_text};
use crate::config::{js_fmt, js_number};
use crate::state::AppState;

/// A foreign key of one column.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Fk {
    pub table: String,
    pub column: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    /// Full type as declared: varchar(255), numeric(10,2), enum('a','b')…
    #[serde(rename = "type")]
    pub kind: String,
    /// Base type, lower case: varchar, int, numeric…
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub primary: bool,
    pub unique: bool,
    /// Filled by the database (auto increment, serial, identity, generated).
    pub auto: bool,
    pub max_length: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fk: Option<Fk>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Index {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
    /// The MySQL branch built `{name, columns, unique, primary}`, the others `{name, unique, primary, columns}`.
    columns_first: bool,
}

impl Serialize for Index {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut st = s.serialize_struct("Index", 4)?;
        st.serialize_field("name", &self.name)?;
        if self.columns_first {
            st.serialize_field("columns", &self.columns)?;
        }
        st.serialize_field("unique", &self.unique)?;
        st.serialize_field("primary", &self.primary)?;
        if !self.columns_first {
            st.serialize_field("columns", &self.columns)?;
        }
        st.end()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub name: String,
    /// 'table' | 'view'.
    #[serde(rename = "type")]
    pub kind: String,
    pub rows: Option<f64>,
    pub size_bytes: Option<f64>,
}

/// One filter of the rows grid (`{ column, op, value }`, read from the `filters` query parameter).
#[derive(Debug, Clone, PartialEq)]
pub struct Filter {
    pub column: String,
    pub op: String,
    pub value: Value,
}

impl Filter {
    /// A filter object as the panel sent it (missing fields read as `undefined`, as in the TS).
    pub fn from_value(v: &Value) -> Filter {
        let field = |k: &str| v.get(k).map_or_else(|| "undefined".to_string(), value_text);
        Filter { column: field("column"), op: field("op"), value: v.get("value").cloned().unwrap_or(Value::Null) }
    }
}

/// A column of CREATE TABLE / ALTER TABLE.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ColumnDef {
    pub name: Option<String>,
    pub kind: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub primary: bool,
    pub auto_increment: bool,
    pub unique: bool,
}

/// JavaScript truthiness.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn opt_str(v: Option<&Value>) -> Option<String> {
    match v {
        None | Some(Value::Null) => None,
        Some(x) => Some(value_text(x)),
    }
}

impl ColumnDef {
    pub fn from_value(v: &Value) -> ColumnDef {
        ColumnDef {
            name: opt_str(v.get("name")),
            kind: opt_str(v.get("type")).unwrap_or_default(),
            nullable: truthy(v.get("nullable")),
            default: opt_str(v.get("default")),
            primary: truthy(v.get("primary")),
            auto_increment: truthy(v.get("autoIncrement")),
            unique: truthy(v.get("unique")),
        }
    }
}

/// One change of ALTER TABLE (`AlterOp`).
#[derive(Debug, Clone, PartialEq)]
pub enum AlterOp {
    Add { column: ColumnDef },
    Drop { name: Option<String> },
    Rename { from: Option<String>, to: Option<String> },
    Modify { name: Option<String>, column: ColumnDef },
    RenameTable { to: Option<String> },
    AddIndex { name: Option<String>, columns: Vec<String>, unique: bool },
    DropIndex { name: Option<String> },
    /// Any other `op`: the TS switch ignored it.
    Other,
}

impl AlterOp {
    pub fn from_value(v: &Value) -> AlterOp {
        let s = |k: &str| opt_str(v.get(k));
        let col = || v.get("column").map(ColumnDef::from_value).unwrap_or_default();
        match v.get("op").and_then(Value::as_str) {
            Some("add") => AlterOp::Add { column: col() },
            Some("drop") => AlterOp::Drop { name: s("name") },
            Some("rename") => AlterOp::Rename { from: s("from"), to: s("to") },
            Some("modify") => AlterOp::Modify { name: s("name"), column: col() },
            Some("renameTable") => AlterOp::RenameTable { to: s("to") },
            Some("addIndex") => AlterOp::AddIndex {
                name: s("name"),
                columns: v.get("columns").and_then(Value::as_array).map(|a| a.iter().map(value_text).collect()).unwrap_or_default(),
                unique: truthy(v.get("unique")),
            },
            Some("dropIndex") => AlterOp::DropIndex { name: s("name") },
            _ => AlterOp::Other,
        }
    }
}

const SYSTEM_DBS: [&str; 4] = ["information_schema", "performance_schema", "mysql", "sys"];

/// `RV_DB_MAX_EXPORT_ROWS` (200 000).
pub static MAX_EXPORT_ROWS: LazyLock<usize> = LazyLock::new(|| crate::config::env_number("RV_DB_MAX_EXPORT_ROWS", 200_000.0).max(0.0) as usize);

/// `Number(v)` for a cell.
fn num(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => *b as u8 as f64,
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_number(s),
        _ => f64::NAN,
    }
}

fn num_or_null(v: &Value) -> Option<f64> {
    if v.is_null() { None } else { Some(num(v)) }
}

/// `String(v)` for a cell.
fn text(v: &Value) -> String {
    value_text(v)
}

fn at(row: &[Value], i: usize) -> &Value {
    row.get(i).unwrap_or(&Value::Null)
}

// ---- identifiers ----

pub fn ident(d: Dialect, name: &str) -> anyhow::Result<String> {
    if name.is_empty() || name.encode_utf16().count() > 128 || name.contains('\0') {
        return fail(format!("\"{name}\" is not a valid name."), 400);
    }
    Ok(if d == Dialect::Mysql { format!("`{}`", name.replace('`', "``")) } else { format!("\"{}\"", name.replace('"', "\"\"")) })
}

/// `ident` of a name that may be missing (`undefined` in the TS).
fn ident_opt(d: Dialect, name: &Option<String>) -> anyhow::Result<String> {
    match name {
        Some(n) => ident(d, n),
        None => fail("\"undefined\" is not a valid name.", 400),
    }
}

/// A table, possibly "schema.table" on PostgreSQL.
pub fn table_ref(d: Dialect, table: &str) -> anyhow::Result<String> {
    if d == Dialect::Postgres
        && let Some((schema, rest)) = table.split_once('.')
    {
        return Ok(format!("{}.{}", ident(d, schema)?, ident(d, rest)?));
    }
    ident(d, table)
}

fn pg_split(table: &str) -> (&str, &str) {
    table.split_once('.').unwrap_or(("public", table))
}

pub fn placeholder(d: Dialect, i: usize) -> String {
    if d == Dialect::Postgres { format!("${i}") } else { "?".into() }
}

// ---- schema ----

pub async fn databases(app: &AppState, s: &mut dyn Session, ws: &str) -> anyhow::Result<Vec<String>> {
    match s.dialect() {
        Dialect::Mysql => Ok(exec(s, "SHOW DATABASES").await?.rows.iter().map(|r| text(at(r, 0))).filter(|n| !SYSTEM_DBS.contains(&n.as_str())).collect()),
        Dialect::Postgres => {
            Ok(exec(s, "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname").await?.rows.iter().map(|r| text(at(r, 0))).collect())
        }
        Dialect::Sqlite => clients::sqlite_files(app, ws).await,
    }
}

pub async fn tables(s: &mut dyn Session, db: &str) -> anyhow::Result<Vec<TableInfo>> {
    match s.dialect() {
        Dialect::Mysql => {
            let r = s
                .run(
                    "SELECT table_name, table_type, table_rows, data_length + index_length FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
                    &[json!(db)],
                    *super::sql_session::MAX_ROWS,
                )
                .await?;
            Ok(r.rows
                .iter()
                .map(|x| TableInfo {
                    name: text(at(x, 0)),
                    kind: if text(at(x, 1)).contains("VIEW") { "view" } else { "table" }.into(),
                    rows: num_or_null(at(x, 2)),
                    size_bytes: num_or_null(at(x, 3)),
                })
                .collect())
        }
        Dialect::Postgres => {
            let r = exec(
                s,
                "SELECT n.nspname, c.relname, c.relkind, GREATEST(c.reltuples, 0)::bigint, pg_total_relation_size(c.oid)
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p','v','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname <> 'public', n.nspname, c.relname",
            )
            .await?;
            Ok(r.rows
                .iter()
                .map(|x| {
                    let schema = text(at(x, 0));
                    let kind = text(at(x, 2));
                    TableInfo {
                        name: if schema == "public" { text(at(x, 1)) } else { format!("{schema}.{}", text(at(x, 1))) },
                        kind: if kind == "v" || kind == "m" { "view" } else { "table" }.into(),
                        rows: Some(num(at(x, 3))),
                        size_bytes: Some(num(at(x, 4))),
                    }
                })
                .collect())
        }
        Dialect::Sqlite => {
            let r = exec(s, "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").await?;
            Ok(r.rows
                .iter()
                .map(|x| TableInfo { name: text(at(x, 0)), kind: if text(at(x, 1)) == "view" { "view" } else { "table" }.into(), rows: None, size_bytes: None })
                .collect())
        }
    }
}

static ENUM_TYPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(enum|set)\(").expect("regex"));
static ENUM_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"'((?:[^']|'')*)'").expect("regex"));
static PAREN_LEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\((\d+)\)").expect("regex"));

fn not_found(table: &str) -> anyhow::Result<Vec<Column>> {
    fail(format!("Table {table} was not found."), 404)
}

pub async fn columns(s: &mut dyn Session, db: &str, table: &str) -> anyhow::Result<Vec<Column>> {
    let idx = indexes(s, db, table).await?;
    let unique_cols: HashSet<String> = idx.iter().filter(|i| i.unique && i.columns.len() == 1).map(|i| i.columns[0].clone()).collect();
    let limit = *super::sql_session::MAX_ROWS;
    match s.dialect() {
        Dialect::Mysql => {
            let r = s
                .run(
                    "SELECT column_name, column_type, data_type, is_nullable, column_default, column_key, extra, character_maximum_length
      FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
                    &[json!(db), json!(table)],
                    limit,
                )
                .await?;
            let fks = s
                .run(
                    "SELECT column_name, referenced_table_name, referenced_column_name FROM information_schema.key_column_usage
      WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL",
                    &[json!(db), json!(table)],
                    limit,
                )
                .await?;
            let fk: HashMap<String, Fk> = fks.rows.iter().map(|x| (text(at(x, 0)), Fk { table: text(at(x, 1)), column: text(at(x, 2)) })).collect();
            if r.rows.is_empty() {
                return not_found(table);
            }
            Ok(r.rows
                .iter()
                .map(|x| {
                    let kind = text(at(x, 1));
                    let extra = if at(x, 6).is_null() { String::new() } else { text(at(x, 6)).to_lowercase() };
                    let name = text(at(x, 0));
                    let key = text(at(x, 5));
                    Column {
                        data_type: text(at(x, 2)).to_lowercase(),
                        nullable: at(x, 3) == "YES",
                        default: if at(x, 4).is_null() { None } else { Some(text(at(x, 4))) },
                        primary: key == "PRI",
                        unique: unique_cols.contains(&name) || key == "UNI",
                        auto: extra.contains("auto_increment") || extra.contains("generated"),
                        max_length: num_or_null(at(x, 7)),
                        enum_values: ENUM_TYPE
                            .is_match(&kind)
                            .then(|| ENUM_VALUE.captures_iter(&kind).map(|m| m[1].replace("''", "'")).collect()),
                        fk: fk.get(&name).cloned(),
                        kind,
                        name,
                    }
                })
                .collect())
        }
        Dialect::Postgres => {
            let (schema, name) = pg_split(table);
            let reg = format!("{}.{}", ident(Dialect::Postgres, schema)?, ident(Dialect::Postgres, name)?);
            let r = s
                .run(
                    "SELECT a.attname, format_type(a.atttypid, a.atttypmod), t.typname, NOT a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
        a.attidentity, a.attgenerated, t.typtype, CASE WHEN a.atttypmod > 4 AND t.typname IN ('varchar','bpchar') THEN a.atttypmod - 4 END,
        (SELECT array_to_string(array_agg(e.enumlabel ORDER BY e.enumsortorder), E'\\x1f') FROM pg_enum e WHERE e.enumtypid = a.atttypid)
      FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
                    &[json!(reg)],
                    limit,
                )
                .await?;
            if r.rows.is_empty() {
                return not_found(table);
            }
            let fks = s
                .run(
                    "SELECT a.attname, nf.nspname, cf.relname, af.attname FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      JOIN pg_class cf ON cf.oid = c.confrelid JOIN pg_namespace nf ON nf.oid = cf.relnamespace
      JOIN pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = c.confkey[1]
      WHERE c.conrelid = to_regclass($1) AND c.contype = 'f' AND array_length(c.conkey, 1) = 1",
                    &[json!(reg)],
                    limit,
                )
                .await?;
            let fk: HashMap<String, Fk> = fks
                .rows
                .iter()
                .map(|x| {
                    let ns = text(at(x, 1));
                    (text(at(x, 0)), Fk { table: if ns == "public" { text(at(x, 2)) } else { format!("{ns}.{}", text(at(x, 2))) }, column: text(at(x, 3)) })
                })
                .collect();
            let pk: HashSet<String> = idx.iter().find(|i| i.primary).map(|i| i.columns.iter().cloned().collect()).unwrap_or_default();
            Ok(r.rows
                .iter()
                .map(|x| {
                    let def = if at(x, 4).is_null() { None } else { Some(text(at(x, 4))) };
                    let name = text(at(x, 0));
                    Column {
                        kind: text(at(x, 1)),
                        data_type: text(at(x, 2)).to_lowercase(),
                        nullable: at(x, 3) == &Value::Bool(true),
                        primary: pk.contains(&name),
                        unique: unique_cols.contains(&name),
                        auto: truthy(Some(at(x, 5))) || truthy(Some(at(x, 6))) || def.as_deref().is_some_and(|d| d.starts_with("nextval(")),
                        max_length: num_or_null(at(x, 8)),
                        enum_values: (at(x, 7) == "e" && truthy(Some(at(x, 9)))).then(|| text(at(x, 9)).split('\u{1f}').map(String::from).collect()),
                        fk: fk.get(&name).cloned(),
                        default: def,
                        name,
                    }
                })
                .collect())
        }
        Dialect::Sqlite => {
            let r = s.run("SELECT name, type, \"notnull\", dflt_value, pk, hidden FROM pragma_table_xinfo(?)", &[json!(table)], limit).await?;
            if r.rows.is_empty() {
                return not_found(table);
            }
            let fks = s.run("SELECT \"from\", \"table\", \"to\" FROM pragma_foreign_key_list(?)", &[json!(table)], limit).await?;
            let fk: HashMap<String, Fk> = fks
                .rows
                .iter()
                .map(|x| (text(at(x, 0)), Fk { table: text(at(x, 1)), column: if at(x, 2).is_null() { "rowid".into() } else { text(at(x, 2)) } }))
                .collect();
            let pk_count = r.rows.iter().filter(|x| num(at(x, 4)) > 0.0).count();
            Ok(r.rows
                .iter()
                .map(|x| {
                    let kind = if at(x, 1).is_null() { String::new() } else { text(at(x, 1)) };
                    let name = text(at(x, 0));
                    let pk = num(at(x, 4)) > 0.0;
                    let falsy = |v: f64| v == 0.0 || v.is_nan();
                    Column {
                        data_type: kind.split('(').next().unwrap_or("").trim().to_lowercase(),
                        nullable: falsy(num(at(x, 2))) && falsy(num(at(x, 4))),
                        default: if at(x, 3).is_null() { None } else { Some(text(at(x, 3))) },
                        primary: pk,
                        unique: unique_cols.contains(&name),
                        // INTEGER PRIMARY KEY is the rowid: SQLite fills it in.
                        auto: (pk && pk_count == 1 && kind.to_uppercase() == "INTEGER") || num(at(x, 5)) > 1.0,
                        max_length: PAREN_LEN.captures(&kind).map(|m| js_number(&m[1])),
                        enum_values: None,
                        fk: fk.get(&name).cloned(),
                        kind,
                        name,
                    }
                })
                .collect())
        }
    }
}

pub async fn indexes(s: &mut dyn Session, db: &str, table: &str) -> anyhow::Result<Vec<Index>> {
    let limit = *super::sql_session::MAX_ROWS;
    match s.dialect() {
        Dialect::Mysql => {
            let r = s
                .run(
                    "SELECT index_name, non_unique, column_name FROM information_schema.statistics
      WHERE table_schema = ? AND table_name = ? ORDER BY index_name, seq_in_index",
                    &[json!(db), json!(table)],
                    limit,
                )
                .await?;
            let mut out: Vec<Index> = Vec::new();
            for x in &r.rows {
                let name = text(at(x, 0));
                let pos = match out.iter().position(|i| i.name == name) {
                    Some(p) => p,
                    None => {
                        out.push(Index { primary: name == "PRIMARY", unique: num(at(x, 1)) == 0.0, name, columns: vec![], columns_first: true });
                        out.len() - 1
                    }
                };
                out[pos].columns.push(text(at(x, 2)));
            }
            Ok(out)
        }
        Dialect::Postgres => {
            let (schema, name) = pg_split(table);
            let reg = format!("{}.{}", ident(Dialect::Postgres, schema)?, ident(Dialect::Postgres, name)?);
            let r = s
                .run(
                    "SELECT ic.relname, ix.indisunique, ix.indisprimary,
        ARRAY(SELECT pg_get_indexdef(ix.indexrelid, k + 1, true) FROM generate_subscripts(ix.indkey, 1) k ORDER BY k)
      FROM pg_index ix JOIN pg_class ic ON ic.oid = ix.indexrelid WHERE ix.indrelid = to_regclass($1) ORDER BY ix.indisprimary DESC, ic.relname",
                    &[json!(reg)],
                    limit,
                )
                .await?;
            Ok(r.rows
                .iter()
                .map(|x| Index {
                    name: text(at(x, 0)),
                    unique: at(x, 1) == &Value::Bool(true),
                    primary: at(x, 2) == &Value::Bool(true),
                    columns: parse_pg_array(at(x, 3)),
                    columns_first: false,
                })
                .collect())
        }
        Dialect::Sqlite => {
            let list = s.run("SELECT name, \"unique\", origin FROM pragma_index_list(?)", &[json!(table)], limit).await?;
            let mut out = Vec::new();
            for x in &list.rows {
                let cols = s.run("SELECT name FROM pragma_index_info(?) ORDER BY seqno", &[json!(text(at(x, 0)))], limit).await?;
                out.push(Index {
                    name: text(at(x, 0)),
                    unique: num(at(x, 1)) == 1.0,
                    primary: at(x, 2) == "pk",
                    columns: cols.rows.iter().map(|c| text(at(c, 0))).collect(),
                    columns_first: false,
                });
            }
            let pk: Vec<String> = s.run("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", &[json!(table)], limit).await?.rows.iter().map(|c| text(at(c, 0))).collect();
            if !pk.is_empty() && !out.iter().any(|i| i.primary) {
                out.insert(0, Index { name: "PRIMARY".into(), unique: true, primary: true, columns: pk, columns_first: false });
            }
            Ok(out)
        }
    }
}

fn parse_pg_array(v: &Value) -> Vec<String> {
    if let Value::Array(a) = v {
        return a.iter().map(text).collect();
    }
    let s = if v.is_null() { String::new() } else { text(v) };
    if s.starts_with('[')
        && let Ok(Value::Array(a)) = serde_json::from_str::<Value>(&s)
    {
        return a.iter().map(text).collect();
    }
    let inner = s.strip_prefix('{').unwrap_or(&s);
    let inner = inner.strip_suffix('}').unwrap_or(inner);
    inner.split(',').filter(|x| !x.is_empty()).map(|x| x.strip_prefix('"').unwrap_or(x).strip_suffix('"').map(String::from).unwrap_or_else(|| x.strip_prefix('"').unwrap_or(x).to_string())).collect()
}

/// Catalog row counts are estimates (stale until ANALYZE, none at all on SQLite): count small tables
/// exactly, in one query.
async fn exact_counts(s: &mut dyn Session, db: &str, list: &mut [TableInfo]) {
    let small: Vec<usize> = list.iter().enumerate().filter(|(_, t)| t.kind == "table" && t.rows.is_none_or(|r| r < 100_000.0)).map(|(i, _)| i).take(100).collect();
    if small.is_empty() {
        return;
    }
    let d = s.dialect();
    let mut parts = Vec::new();
    for (i, &k) in small.iter().enumerate() {
        let from = if d == Dialect::Mysql {
            ident(Dialect::Mysql, db).and_then(|a| Ok(format!("{a}.{}", ident(Dialect::Mysql, &list[k].name)?)))
        } else {
            table_ref(d, &list[k].name)
        };
        let Ok(from) = from else { return };
        parts.push(format!("SELECT {i} AS i, COUNT(*) AS n FROM {from}"));
    }
    // On failure the estimates stay.
    if let Ok(r) = s.run(&parts.join(" UNION ALL "), &[], small.len()).await {
        for row in &r.rows {
            let i = num(at(row, 0));
            if let Some(&k) = (i >= 0.0).then(|| small.get(i as usize)).flatten() {
                list[k].rows = Some(num(at(row, 1)));
            }
        }
    }
}

/// The whole tree for the panel: tables with their columns and indexes (capped for huge schemas).
pub async fn schema(app: &AppState, s: &mut dyn Session, ws: &str, db: &str) -> anyhow::Result<Value> {
    let mut list = tables(s, db).await?;
    exact_counts(s, db, &mut list).await;
    let mut detailed = Vec::new();
    for t in list.iter().take(300) {
        let cols = columns(s, db, &t.name).await.unwrap_or_default();
        let idx = if t.kind == "table" { indexes(s, db, &t.name).await.unwrap_or_default() } else { vec![] };
        let mut v = serde_json::to_value(t)?;
        if let Value::Object(m) = &mut v {
            m.insert("columns".into(), serde_json::to_value(cols)?);
            m.insert("indexes".into(), serde_json::to_value(idx)?);
        }
        detailed.push(v);
    }
    Ok(json!({ "databases": databases(app, s, ws).await?, "tables": detailed }))
}

// ---- rows ----

/// How rows are identified for edits: the primary key, else a hidden row id (ctid, rowid), else every column.
async fn key_info(s: &mut dyn Session, db: &str, table: &str) -> anyhow::Result<(Vec<Column>, Vec<String>, Option<&'static str>)> {
    let cols = columns(s, db, table).await?;
    let pk: Vec<String> = cols.iter().filter(|c| c.primary).map(|c| c.name.clone()).collect();
    if !pk.is_empty() {
        return Ok((cols, pk, None));
    }
    match s.dialect() {
        Dialect::Postgres => Ok((cols, vec!["__rv_ctid".into()], Some("ctid::text AS __rv_ctid"))),
        Dialect::Sqlite => Ok((cols, vec!["__rv_rowid".into()], Some("rowid AS __rv_rowid"))),
        Dialect::Mysql => {
            let key = cols.iter().map(|c| c.name.clone()).collect();
            Ok((cols, key, None))
        }
    }
}

fn where_for(d: Dialect, filters: &[Filter], cols: &[Column], start: usize) -> anyhow::Result<(String, Vec<Value>)> {
    let mut params: Vec<Value> = Vec::new();
    let mut parts: Vec<String> = Vec::new();
    let names: HashSet<&str> = cols.iter().map(|c| c.name.as_str()).collect();
    for f in filters {
        if !names.contains(f.column.as_str()) {
            return fail(format!("Unknown column {}.", f.column), 400);
        }
        let c = ident(d, &f.column)?;
        let as_text = match d {
            Dialect::Postgres => format!("{c}::text"),
            Dialect::Mysql => format!("CAST({c} AS CHAR)"),
            Dialect::Sqlite => c.clone(),
        };
        let raw = if f.value.is_null() { String::new() } else { text(&f.value) };
        let mut p = |v: Value| {
            params.push(v);
            placeholder(d, start + params.len() - 1)
        };
        let like = if d == Dialect::Postgres { "ILIKE" } else { "LIKE" };
        match f.op.as_str() {
            op @ ("=" | "!=" | "<" | ">" | "<=" | ">=") => {
                let v = if f.value.is_null() { json!("") } else { f.value.clone() };
                let ph = p(v);
                parts.push(format!("{} {} {ph}", if d == Dialect::Postgres { &as_text } else { &c }, if op == "!=" { "<>" } else { op }));
            }
            "contains" => {
                let ph = p(json!(format!("%{raw}%")));
                parts.push(format!("{as_text} {like} {ph}"));
            }
            "starts" => {
                let ph = p(json!(format!("{raw}%")));
                parts.push(format!("{as_text} {like} {ph}"));
            }
            "null" => parts.push(format!("{c} IS NULL")),
            "notnull" => parts.push(format!("{c} IS NOT NULL")),
            other => return fail(format!("Unknown filter \"{other}\"."), 400),
        }
    }
    Ok((if parts.is_empty() { String::new() } else { format!(" WHERE {}", parts.join(" AND ")) }, params))
}

/// Which page of rows (`page` and `size` are the numbers as the query string gave them: NaN reaches
/// the database as in the TS).
#[derive(Debug, Clone, Default)]
pub struct RowsOptions {
    pub page: f64,
    pub size: f64,
    pub sort: Option<String>,
    pub desc: bool,
    pub filters: Vec<Filter>,
}

/// A page of rows: `{ columns, key, rows, names, total, page, size }`.
pub async fn rows(s: &mut dyn Session, db: &str, table: &str, o: &RowsOptions) -> anyhow::Result<Value> {
    let (page, size, sort, desc, filters) = (o.page, o.size, o.sort.as_deref(), o.desc, o.filters.as_slice());
    let d = s.dialect();
    let (cols, key, hidden) = key_info(s, db, table).await?;
    let t = table_ref(d, table)?;
    let (where_sql, params) = where_for(d, filters, &cols, 1)?;
    if let Some(sort) = sort
        && !cols.iter().any(|c| c.name == sort)
    {
        return fail(format!("Unknown column {sort}."), 400);
    }
    let order = match sort {
        Some(sort) => format!(" ORDER BY {} {}", ident(d, sort)?, if desc { "DESC" } else { "ASC" }),
        None if !key.is_empty() && hidden.is_none() && key.len() < cols.len() => {
            format!(" ORDER BY {}", key.iter().map(|k| ident(d, k)).collect::<anyhow::Result<Vec<_>>>()?.join(", "))
        }
        None => String::new(),
    };
    // Math.min(Math.max(1, size), 1000): NaN stays NaN.
    let size = if size.is_nan() { f64::NAN } else { size.clamp(1.0, 1000.0) };
    let offset = if page.is_nan() { f64::NAN } else { page.max(0.0) } * size;
    let select = match hidden {
        Some(h) if d == Dialect::Postgres => format!("{h}, {t}.*"),
        Some(h) => format!("{h}, *"),
        None => "*".into(),
    };
    let limit = if size.is_nan() { 0 } else { size as usize };
    let data = s.run(&format!("SELECT {select} FROM {t}{where_sql}{order} LIMIT {} OFFSET {}", js_fmt(size), js_fmt(offset)), &params, limit).await?;
    let count = s.run(&format!("SELECT COUNT(*) FROM {t}{where_sql}"), &params, *super::sql_session::MAX_ROWS).await?;
    let total = count.rows.first().and_then(|r| r.first()).map_or(0.0, num);
    Ok(json!({ "columns": cols, "key": key, "rows": data.rows, "names": data.columns, "total": total, "page": page, "size": size }))
}

fn key_where(d: Dialect, key: &Map<String, Value>, start: usize) -> anyhow::Result<(String, Vec<Value>)> {
    let mut parts = Vec::new();
    let mut params = Vec::new();
    for (k, v) in key {
        let col = match k.as_str() {
            "__rv_ctid" => "ctid".to_string(),
            "__rv_rowid" => "rowid".to_string(),
            _ => ident(d, k)?,
        };
        if v.is_null() {
            parts.push(if d == Dialect::Mysql { format!("{col} <=> NULL") } else { format!("{col} IS NULL") });
            continue;
        }
        params.push(v.clone());
        parts.push(format!("{col} = {}{}", placeholder(d, start + params.len() - 1), if k == "__rv_ctid" { "::tid" } else { "" }));
    }
    if parts.is_empty() {
        return fail("Which row? The key is missing.", 400);
    }
    Ok((parts.join(" AND "), params))
}

fn check_columns(cols: &[Column], values: &Map<String, Value>) -> anyhow::Result<()> {
    let names: HashSet<&str> = cols.iter().map(|c| c.name.as_str()).collect();
    match values.keys().find(|k| !names.contains(k.as_str())) {
        Some(k) => fail(format!("Unknown column {k}."), 400),
        None => Ok(()),
    }
}

pub async fn insert_row(s: &mut dyn Session, db: &str, table: &str, values: &Map<String, Value>) -> anyhow::Result<Option<i64>> {
    let d = s.dialect();
    let cols = columns(s, db, table).await?;
    check_columns(&cols, values)?;
    let t = table_ref(d, table)?;
    let keys: Vec<&String> = values.keys().collect();
    let sql = if !keys.is_empty() {
        let names = keys.iter().map(|k| ident(d, k)).collect::<anyhow::Result<Vec<_>>>()?.join(", ");
        let marks = (1..=keys.len()).map(|i| placeholder(d, i)).collect::<Vec<_>>().join(", ");
        format!("INSERT INTO {t} ({names}) VALUES ({marks})")
    } else if d == Dialect::Mysql {
        format!("INSERT INTO {t} () VALUES ()")
    } else {
        format!("INSERT INTO {t} DEFAULT VALUES")
    };
    let params: Vec<Value> = values.values().cloned().collect();
    Ok(s.run(&sql, &params, *super::sql_session::MAX_ROWS).await?.affected)
}

pub async fn update_row(s: &mut dyn Session, db: &str, table: &str, key: &Map<String, Value>, values: &Map<String, Value>) -> anyhow::Result<Option<i64>> {
    let d = s.dialect();
    let cols = columns(s, db, table).await?;
    check_columns(&cols, values)?;
    if values.is_empty() {
        return fail("Nothing to change.", 400);
    }
    let set = values.keys().enumerate().map(|(i, k)| Ok(format!("{} = {}", ident(d, k)?, placeholder(d, i + 1)))).collect::<anyhow::Result<Vec<_>>>()?.join(", ");
    let (w, wp) = key_where(d, key, values.len() + 1)?;
    let limit = if d == Dialect::Mysql { " LIMIT 1" } else { "" };
    let mut params: Vec<Value> = values.values().cloned().collect();
    params.extend(wp);
    let r = s.run(&format!("UPDATE {} SET {set} WHERE {w}{limit}", table_ref(d, table)?), &params, *super::sql_session::MAX_ROWS).await?;
    if r.affected == Some(0) {
        return fail("That row has changed or is gone. Reload and try again.", 409);
    }
    Ok(r.affected)
}

pub async fn delete_rows(s: &mut dyn Session, _db: &str, table: &str, keys: &[Map<String, Value>]) -> anyhow::Result<i64> {
    if keys.is_empty() {
        return fail("Pick rows to delete.", 400);
    }
    if keys.len() > 1000 {
        return fail("Delete at most 1000 rows at once.", 400);
    }
    let d = s.dialect();
    let mut n = 0;
    for key in keys {
        let (w, params) = key_where(d, key, 1)?;
        let sql = format!("DELETE FROM {} WHERE {w}{}", table_ref(d, table)?, if d == Dialect::Mysql { " LIMIT 1" } else { "" });
        n += s.run(&sql, &params, *super::sql_session::MAX_ROWS).await?.affected.unwrap_or(0);
    }
    Ok(n)
}

// ---- tables ----

static TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[A-Za-z][A-Za-z0-9_ ]*(\([0-9A-Za-z_ ,'.-]*\))?( ?\[\])?( unsigned)?( (with|without) time zone)?$").expect("regex")
});
static RAW_DEFAULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^(-?\d+(\.\d+)?|null|true|false|current_timestamp(\(\d?\))?|now\(\)|current_date|current_time|localtimestamp|gen_random_uuid\(\)|uuid\(\)|\(.*\))$")
        .expect("regex")
});

fn default_sql(def: &str) -> String {
    let t = def.trim();
    if RAW_DEFAULT.is_match(t) { t.to_string() } else { format!("'{}'", def.replace('\'', "''")) }
}

fn column_sql(d: Dialect, c: &ColumnDef, inline_pk: bool) -> anyhow::Result<String> {
    if !TYPE.is_match(c.kind.trim()) {
        return fail(format!("\"{}\" is not a column type.", c.kind), 400);
    }
    let mut kind = c.kind.trim().to_string();
    let mut parts = vec![ident_opt(d, &c.name)?];
    if c.auto_increment {
        if d == Dialect::Postgres {
            kind = if kind.to_lowercase().contains("big") { "bigint" } else { "integer" }.into();
        }
        if d == Dialect::Sqlite {
            kind = "INTEGER".into();
        }
    }
    parts.push(kind);
    if c.auto_increment && d == Dialect::Postgres {
        parts.push("GENERATED BY DEFAULT AS IDENTITY".into());
    }
    if inline_pk {
        parts.push("PRIMARY KEY".into());
    }
    if c.auto_increment && d == Dialect::Sqlite && inline_pk {
        parts.push("AUTOINCREMENT".into());
    }
    if !c.nullable && !inline_pk {
        parts.push("NOT NULL".into());
    }
    if let Some(def) = c.default.as_deref().filter(|d| !d.is_empty()) {
        parts.push(format!("DEFAULT {}", default_sql(def)));
    }
    if c.auto_increment && d == Dialect::Mysql {
        parts.push("AUTO_INCREMENT".into());
    }
    if c.unique && !c.primary {
        parts.push("UNIQUE".into());
    }
    Ok(parts.join(" "))
}

pub fn create_table_sql(d: Dialect, name: &str, cols: &[ColumnDef]) -> anyhow::Result<String> {
    if cols.is_empty() {
        return fail("Add at least one column.", 400);
    }
    let pk: Vec<&ColumnDef> = cols.iter().filter(|c| c.primary).collect();
    // SQLite needs AUTOINCREMENT on the column itself, so a single-column key is written inline.
    let inline = d == Dialect::Sqlite && pk.len() == 1;
    let mut lines = cols.iter().map(|c| column_sql(d, c, inline && c.primary)).collect::<anyhow::Result<Vec<_>>>()?;
    if !pk.is_empty() && !inline {
        lines.push(format!("PRIMARY KEY ({})", pk.iter().map(|c| ident_opt(d, &c.name)).collect::<anyhow::Result<Vec<_>>>()?.join(", ")));
    }
    Ok(format!("CREATE TABLE {} (\n  {}\n)", table_ref(d, name)?, lines.join(",\n  ")))
}

pub fn alter_sql(d: Dialect, table: &str, ops: &[AlterOp]) -> anyhow::Result<Vec<String>> {
    let t = table_ref(d, table)?;
    let mut out = Vec::new();
    for o in ops {
        match o {
            AlterOp::Add { column } => {
                out.push(format!("ALTER TABLE {t} ADD COLUMN {}", column_sql(d, &ColumnDef { primary: false, ..column.clone() }, false)?))
            }
            AlterOp::Drop { name } => out.push(format!("ALTER TABLE {t} DROP COLUMN {}", ident_opt(d, name)?)),
            AlterOp::Rename { from, to } => out.push(format!("ALTER TABLE {t} RENAME COLUMN {} TO {}", ident_opt(d, from)?, ident_opt(d, to)?)),
            AlterOp::RenameTable { to } => out.push(if d == Dialect::Mysql {
                format!("RENAME TABLE {t} TO {}", ident_opt(d, to)?)
            } else {
                format!("ALTER TABLE {t} RENAME TO {}", ident_opt(d, to)?)
            }),
            AlterOp::AddIndex { name, columns, unique } => {
                if columns.is_empty() {
                    return fail("Pick the columns of the index.", 400);
                }
                let cols = columns.iter().map(|c| ident(d, c)).collect::<anyhow::Result<Vec<_>>>()?.join(", ");
                out.push(format!("CREATE {}INDEX {} ON {t} ({cols})", if *unique { "UNIQUE " } else { "" }, ident_opt(d, name)?));
            }
            AlterOp::DropIndex { name } => out.push(match d {
                Dialect::Mysql => format!("DROP INDEX {} ON {t}", ident_opt(d, name)?),
                Dialect::Postgres if table.contains('.') => format!("DROP INDEX {}.{}", ident(d, table.split('.').next().unwrap_or(""))?, ident_opt(d, name)?),
                _ => format!("DROP INDEX {}", ident_opt(d, name)?),
            }),
            AlterOp::Modify { name, column: c } => {
                if d == Dialect::Sqlite {
                    return fail("SQLite cannot change a column. Add a new column, copy the data, then drop the old one.", 400);
                }
                if d == Dialect::Mysql {
                    let head = if name != &c.name { format!("CHANGE COLUMN {}", ident_opt(d, name)?) } else { "MODIFY COLUMN".into() };
                    out.push(format!("ALTER TABLE {t} {head} {}", column_sql(d, &ColumnDef { primary: false, unique: false, ..c.clone() }, false)?));
                } else {
                    if !TYPE.is_match(c.kind.trim()) {
                        return fail(format!("\"{}\" is not a column type.", c.kind), 400);
                    }
                    let col = ident_opt(d, name)?;
                    let kind = c.kind.trim();
                    out.push(format!("ALTER TABLE {t} ALTER COLUMN {col} TYPE {kind} USING {col}::{kind}"));
                    out.push(format!("ALTER TABLE {t} ALTER COLUMN {col} {}", if c.nullable { "DROP NOT NULL" } else { "SET NOT NULL" }));
                    out.push(match c.default.as_deref().filter(|d| !d.is_empty()) {
                        Some(def) => format!("ALTER TABLE {t} ALTER COLUMN {col} SET DEFAULT {}", default_sql(def)),
                        None => format!("ALTER TABLE {t} ALTER COLUMN {col} DROP DEFAULT"),
                    });
                    if name != &c.name {
                        out.push(format!("ALTER TABLE {t} RENAME COLUMN {col} TO {}", ident_opt(d, &c.name)?));
                    }
                }
            }
            AlterOp::Other => {}
        }
    }
    Ok(out)
}

// ---- export ----

/// A whole table, up to MAX_EXPORT_ROWS.
pub async fn all_rows(s: &mut dyn Session, table: &str) -> anyhow::Result<QueryResult> {
    let t = table_ref(s.dialect(), table)?;
    s.run(&format!("SELECT * FROM {t}"), &[], *MAX_EXPORT_ROWS).await
}

pub fn to_csv(names: &[String], data: &[Vec<Value>]) -> String {
    let esc = |s: String| if s.contains(['"', ',', '\n', '\r']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s };
    let cell = |v: &Value| if v.is_null() { String::new() } else { esc(text(v)) };
    let mut lines = vec![names.iter().map(|n| esc(n.clone())).collect::<Vec<_>>().join(",")];
    lines.extend(data.iter().map(|r| r.iter().map(cell).collect::<Vec<_>>().join(",")));
    lines.join("\n") + "\n"
}

pub fn to_json(names: &[String], data: &[Vec<Value>]) -> String {
    let mut list: Vec<Value> = data
        .iter()
        .map(|r| {
            let mut m = Map::new();
            for (i, n) in names.iter().enumerate() {
                // An absent cell is `undefined`: JSON.stringify leaves the key out.
                if let Some(v) = r.get(i) {
                    m.insert(n.clone(), v.clone());
                } else {
                    m.remove(n);
                }
            }
            Value::Object(m)
        })
        .collect();
    list.iter_mut().for_each(crate::error::js_numbers);
    serde_json::to_string_pretty(&list).unwrap_or_else(|_| "[]".into()) + "\n"
}

static DEFINER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"DEFINER=\S+ ").expect("regex"));
static NEXTVAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^nextval\('([^']+)'::regclass\)$").expect("regex"));

fn first_cell(r: &QueryResult, col: usize) -> String {
    r.rows.first().map_or_else(|| "undefined".to_string(), |row| text(at(row, col)))
}

/// A plain SQL dump (structure + data) the same engine can import again.
pub async fn dump(s: &mut dyn Session, db: &str, only: Option<&[String]>) -> anyhow::Result<String> {
    let d = s.dialect();
    let list: Vec<TableInfo> = tables(s, db).await?.into_iter().filter(|t| only.is_none_or(|o| o.is_empty() || o.contains(&t.name))).collect();
    let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ");
    let dialect = match d {
        Dialect::Mysql => "mysql",
        Dialect::Postgres => "postgres",
        Dialect::Sqlite => "sqlite",
    };
    let mut out: Vec<String> = vec![format!("-- Runverse SQL dump of {db} ({dialect}), {now}"), String::new()];
    let mut tail: Vec<String> = Vec::new();
    match d {
        Dialect::Mysql => out.extend(["SET FOREIGN_KEY_CHECKS=0;".into(), "SET NAMES utf8mb4;".into(), String::new()]),
        Dialect::Sqlite => out.extend(["PRAGMA foreign_keys=OFF;".into(), "BEGIN;".into(), String::new()]),
        Dialect::Postgres => {
            let enums = exec(
                s,
                "SELECT t.typname, array_to_string(array_agg(quote_literal(e.enumlabel) ORDER BY e.enumsortorder), ', ')
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' GROUP BY t.typname",
            )
            .await?;
            for e in &enums.rows {
                out.push(format!(
                    "DO $$ BEGIN CREATE TYPE {} AS ENUM ({}); EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
                    ident(d, &text(at(e, 0)))?,
                    text(at(e, 1))
                ));
            }
            if !enums.rows.is_empty() {
                out.push(String::new());
            }
        }
    }
    let limit = *super::sql_session::MAX_ROWS;
    for t in &list {
        let r#ref = table_ref(d, &t.name)?;
        if t.kind == "view" {
            match d {
                Dialect::Mysql => {
                    let def = first_cell(&exec(s, &format!("SHOW CREATE VIEW {}", r#ref)).await?, 1);
                    tail.extend([format!("DROP VIEW IF EXISTS {};", r#ref), format!("{};", DEFINER.replace(&def, "")), String::new()]);
                }
                Dialect::Postgres => {
                    let def = first_cell(&s.run("SELECT pg_get_viewdef(to_regclass($1), true)", &[json!(r#ref)], limit).await?, 0);
                    tail.extend([format!("CREATE OR REPLACE VIEW {} AS {def}", r#ref), String::new()]);
                }
                Dialect::Sqlite => {
                    let def = first_cell(&s.run("SELECT sql FROM sqlite_master WHERE name = ?", &[json!(t.name)], limit).await?, 0);
                    tail.extend([format!("{def};"), String::new()]);
                }
            }
            continue;
        }
        out.push(format!("-- {}", t.name));
        out.push(format!("DROP TABLE IF EXISTS {}{};", r#ref, if d == Dialect::Postgres { " CASCADE" } else { "" }));
        match d {
            Dialect::Mysql => out.push(format!("{};", first_cell(&exec(s, &format!("SHOW CREATE TABLE {}", r#ref)).await?, 1))),
            Dialect::Sqlite => {
                out.push(format!("{};", first_cell(&s.run("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", &[json!(t.name)], limit).await?, 0)));
                let idx = s.run("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL", &[json!(t.name)], limit).await?;
                tail.extend(idx.rows.iter().map(|r| format!("{};", text(at(r, 0)))));
            }
            Dialect::Postgres => {
                let (create, after, seqs) = pg_create(s, &t.name).await?;
                out.extend(seqs);
                out.push(create);
                tail.extend(after);
            }
        }
        let data = all_rows(s, &t.name).await?;
        let cols = data.columns.iter().map(|c| ident(d, c)).collect::<anyhow::Result<Vec<_>>>()?.join(", ");
        for chunk in data.rows.chunks(100) {
            let values: Vec<String> = chunk.iter().map(|r| format!("({})", r.iter().map(|v| literal_for(s, v)).collect::<Vec<_>>().join(", "))).collect();
            out.push(format!("INSERT INTO {} ({cols}) VALUES\n{};", r#ref, values.join(",\n")));
        }
        if d == Dialect::Postgres {
            for c in columns(s, db, &t.name).await? {
                if c.auto {
                    tail.push(format!(
                        "SELECT setval(pg_get_serial_sequence('{}', '{}'), COALESCE((SELECT MAX({}) FROM {}), 0) + 1, false);",
                        r#ref.replace('\'', "''"),
                        c.name.replace('\'', "''"),
                        ident(d, &c.name)?,
                        r#ref
                    ));
                }
            }
        }
        out.push(String::new());
    }
    out.extend(tail);
    if d == Dialect::Mysql {
        out.push("SET FOREIGN_KEY_CHECKS=1;".into());
    }
    if d == Dialect::Sqlite {
        out.push("COMMIT;".into());
    }
    Ok(out.join("\n") + "\n")
}

fn literal_for(s: &dyn Session, v: &Value) -> String {
    if let Value::String(t) = v
        && let Some(hex) = t.strip_prefix("\\x")
        && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return if s.dialect() == Dialect::Postgres { format!("'\\x{hex}'::bytea") } else { format!("X'{hex}'") };
    }
    s.literal(v)
}

async fn pg_create(s: &mut dyn Session, table: &str) -> anyhow::Result<(String, Vec<String>, Vec<String>)> {
    let (schema, name) = pg_split(table);
    let reg = format!("{}.{}", ident(Dialect::Postgres, schema)?, ident(Dialect::Postgres, name)?);
    let limit = *super::sql_session::MAX_ROWS;
    let cols = s
        .run(
            "SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
            &[json!(reg)],
            limit,
        )
        .await?;
    let mut seqs = Vec::new();
    let mut lines = Vec::new();
    for c in &cols.rows {
        let mut line = format!("{} {}", ident(Dialect::Postgres, &text(at(c, 0)))?, text(at(c, 1)));
        if at(c, 4) == "a" {
            line += " GENERATED ALWAYS AS IDENTITY";
        } else if at(c, 4) == "d" {
            line += " GENERATED BY DEFAULT AS IDENTITY";
        } else if at(c, 5) == "s" {
            line += &format!(" GENERATED ALWAYS AS ({}) STORED", text(at(c, 3)));
        } else if !at(c, 3).is_null() {
            let def = text(at(c, 3));
            if let Some(m) = NEXTVAL.captures(&def) {
                seqs.push(format!("CREATE SEQUENCE IF NOT EXISTS {};", &m[1]));
            }
            line += &format!(" DEFAULT {def}");
        }
        if at(c, 2) == &Value::Bool(true) {
            line += " NOT NULL";
        }
        lines.push(line);
    }
    let cons = s
        .run("SELECT conname, contype, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = to_regclass($1) ORDER BY contype <> 'p', conname", &[json!(reg)], limit)
        .await?;
    let mut after = Vec::new();
    for c in &cons.rows {
        let def = format!("CONSTRAINT {} {}", ident(Dialect::Postgres, &text(at(c, 0)))?, text(at(c, 2)));
        if at(c, 1) == "f" {
            after.push(format!("ALTER TABLE {reg} ADD {def};"));
        } else {
            lines.push(def);
        }
    }
    let idx = s
        .run(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2
    AND indexname NOT IN (SELECT conname FROM pg_constraint WHERE conrelid = to_regclass($3))",
            &[json!(schema), json!(name), json!(reg)],
            limit,
        )
        .await?;
    after.extend(idx.rows.iter().map(|i| format!("{};", text(at(i, 0)))));
    Ok((format!("CREATE TABLE {reg} (\n  {}\n);", lines.join(",\n  ")), after, seqs))
}

// ---- import ----

/// Parses CSV text: the delimiter is whichever of `,` `;` or tab appears most in the first line.
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let t: Vec<char> = text.strip_prefix('\u{feff}').unwrap_or(text).chars().collect();
    let first_end = t.iter().position(|c| *c == '\n').unwrap_or(t.len());
    let first = &t[..first_end];
    // The sort is stable: on a tie the earlier delimiter wins.
    let mut counts: Vec<(char, usize)> = [',', ';', '\t'].iter().map(|d| (*d, first.iter().filter(|c| *c == d).count())).collect();
    counts.sort_by_key(|c| std::cmp::Reverse(c.1));
    let delim = counts[0].0;
    let mut out = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let (mut i, mut quoted) = (0usize, false);
    while i < t.len() {
        let c = t[i];
        if quoted {
            if c == '"' {
                if t.get(i + 1) == Some(&'"') {
                    field.push('"');
                    i += 2;
                    continue;
                }
                quoted = false;
                i += 1;
                continue;
            }
            field.push(c);
            i += 1;
            continue;
        }
        if c == '"' && field.is_empty() {
            quoted = true;
            i += 1;
            continue;
        }
        if c == delim {
            row.push(std::mem::take(&mut field));
            i += 1;
            continue;
        }
        if c == '\n' || c == '\r' {
            row.push(std::mem::take(&mut field));
            if row.len() > 1 || !row[0].is_empty() {
                out.push(std::mem::take(&mut row));
            }
            row.clear();
            i += if c == '\r' && t.get(i + 1) == Some(&'\n') { 2 } else { 1 };
            continue;
        }
        field.push(c);
        i += 1;
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        out.push(row);
    }
    out
}

static TEXTUAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)char|text|clob|string|json|enum|set|uuid").expect("regex"));

/// Inserts CSV rows (first line = column names) into an existing table, in one transaction:
/// `{ inserted, skippedColumns }`.
pub async fn import_csv(s: &mut dyn Session, db: &str, table: &str, text: &str, skip_auto: bool) -> anyhow::Result<Value> {
    let data = parse_csv(text);
    if data.len() < 2 {
        return fail("The CSV file needs a header line and at least one row.", 400);
    }
    let d = s.dialect();
    let header: Vec<String> = data[0].iter().map(|h| h.trim().to_string()).collect();
    let cols = columns(s, db, table).await?;
    let mut by_name: HashMap<String, &Column> = HashMap::new();
    for c in &cols {
        by_name.insert(c.name.to_lowercase(), c);
    }
    // skipAuto: let the database number the rows (an exported id column would clash with existing rows).
    let used: Vec<Option<&Column>> = header.iter().map(|h| by_name.get(&h.to_lowercase()).copied().filter(|c| !(skip_auto && c.auto))).collect();
    let unknown: Vec<String> = header
        .iter()
        .enumerate()
        .filter(|(i, h)| used[*i].is_none() && !(skip_auto && by_name.get(&h.to_lowercase()).is_some_and(|c| c.auto)))
        .map(|(_, h)| h.clone())
        .collect();
    if unknown.len() == header.len() {
        return fail(format!("None of the CSV columns ({}) are in {table}.", header.iter().take(5).cloned().collect::<Vec<_>>().join(", ")), 400);
    }
    let keep: Vec<usize> = used.iter().enumerate().filter(|(_, c)| c.is_some()).map(|(i, _)| i).collect();
    let t = table_ref(d, table)?;
    let names = keep.iter().map(|&i| ident(d, &used[i].map(|c| c.name.clone()).unwrap_or_default())).collect::<anyhow::Result<Vec<_>>>()?.join(", ");
    exec(s, if d == Dialect::Mysql { "START TRANSACTION" } else { "BEGIN" }).await?;
    let mut n = 0usize;
    let res: anyhow::Result<()> = async {
        for chunk in data[1..].chunks(100) {
            let mut params: Vec<Value> = Vec::new();
            let mut values = Vec::new();
            for row in chunk {
                let marks: Vec<String> = keep
                    .iter()
                    .map(|&i| {
                        let raw = row.get(i).map(String::as_str).unwrap_or("");
                        let textual = used[i].is_some_and(|c| TEXTUAL.is_match(&c.kind));
                        params.push(if raw == "\\N" || raw == "NULL" || (raw.is_empty() && !textual) { Value::Null } else { json!(raw) });
                        placeholder(d, params.len())
                    })
                    .collect();
                values.push(format!("({})", marks.join(", ")));
            }
            s.run(&format!("INSERT INTO {t} ({names}) VALUES {}", values.join(", ")), &params, *super::sql_session::MAX_ROWS).await?;
            n += chunk.len();
        }
        exec(s, "COMMIT").await?;
        Ok(())
    }
    .await;
    if let Err(e) = res {
        let _ = exec(s, "ROLLBACK").await;
        return Err(e);
    }
    Ok(json!({ "inserted": n, "skippedColumns": unknown }))
}

#[cfg(test)]
mod tests {
    use super::super::sql_session::SqliteSession;
    use super::*;

    async fn shop() -> SqliteSession {
        let mut s = SqliteSession::local(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        s.script(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, email VARCHAR(190) NOT NULL UNIQUE, name TEXT);
             CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), title TEXT DEFAULT 'x');
             CREATE INDEX posts_user ON posts (user_id);
             CREATE TABLE loose (a TEXT, b INT);
             CREATE VIEW v AS SELECT * FROM users;
             INSERT INTO users (email, name) VALUES ('a@x', 'Ann'), ('b@x', 'Bob');",
        )
        .await
        .unwrap();
        s
    }

    #[test]
    fn identifiers() {
        assert_eq!(ident(Dialect::Mysql, "a`b").unwrap(), "`a``b`");
        assert_eq!(ident(Dialect::Postgres, "a\"b").unwrap(), "\"a\"\"b\"");
        assert_eq!(ident(Dialect::Sqlite, "").unwrap_err().to_string(), "\"\" is not a valid name.");
        assert_eq!(table_ref(Dialect::Postgres, "s.t.u").unwrap(), "\"s\".\"t.u\"");
        assert_eq!(table_ref(Dialect::Mysql, "s.t").unwrap(), "`s.t`");
        assert_eq!(placeholder(Dialect::Postgres, 3), "$3");
    }

    #[test]
    fn create_and_alter() {
        let cols: Vec<ColumnDef> = [
            json!({"name": "id", "type": "bigint", "primary": true, "autoIncrement": true}),
            json!({"name": "email", "type": "varchar(190)", "unique": true}),
            json!({"name": "at", "type": "timestamp", "nullable": true, "default": "now()"}),
            json!({"name": "note", "type": "text", "default": "it's"}),
        ]
        .iter()
        .map(ColumnDef::from_value)
        .collect();
        assert_eq!(
            create_table_sql(Dialect::Sqlite, "t", &cols).unwrap(),
            "CREATE TABLE \"t\" (\n  \"id\" INTEGER PRIMARY KEY AUTOINCREMENT,\n  \"email\" varchar(190) NOT NULL UNIQUE,\n  \"at\" timestamp DEFAULT now(),\n  \"note\" text NOT NULL DEFAULT 'it''s'\n)"
        );
        assert_eq!(
            create_table_sql(Dialect::Postgres, "t", &cols[..2]).unwrap(),
            "CREATE TABLE \"t\" (\n  \"id\" bigint GENERATED BY DEFAULT AS IDENTITY NOT NULL,\n  \"email\" varchar(190) NOT NULL UNIQUE,\n  PRIMARY KEY (\"id\")\n)"
        );
        assert_eq!(
            create_table_sql(Dialect::Mysql, "t", &cols[..1]).unwrap(),
            "CREATE TABLE `t` (\n  `id` bigint NOT NULL AUTO_INCREMENT,\n  PRIMARY KEY (`id`)\n)"
        );
        assert_eq!(create_table_sql(Dialect::Mysql, "t", &[]).unwrap_err().to_string(), "Add at least one column.");
        let bad = ColumnDef::from_value(&json!({"name": "x", "type": "int; drop"}));
        assert_eq!(create_table_sql(Dialect::Mysql, "t", &[bad]).unwrap_err().to_string(), "\"int; drop\" is not a column type.");

        let ops: Vec<AlterOp> = [
            json!({"op": "add", "column": {"name": "c", "type": "int", "nullable": true}}),
            json!({"op": "rename", "from": "a", "to": "b"}),
            json!({"op": "addIndex", "name": "i", "columns": ["a", "b"], "unique": true}),
            json!({"op": "dropIndex", "name": "i"}),
            json!({"op": "renameTable", "to": "u"}),
            json!({"op": "nope"}),
        ]
        .iter()
        .map(AlterOp::from_value)
        .collect();
        assert_eq!(
            alter_sql(Dialect::Mysql, "t", &ops).unwrap(),
            vec![
                "ALTER TABLE `t` ADD COLUMN `c` int",
                "ALTER TABLE `t` RENAME COLUMN `a` TO `b`",
                "CREATE UNIQUE INDEX `i` ON `t` (`a`, `b`)",
                "DROP INDEX `i` ON `t`",
                "RENAME TABLE `t` TO `u`",
            ]
        );
        let modify = AlterOp::from_value(&json!({"op": "modify", "name": "a", "column": {"name": "b", "type": "text", "default": "0"}}));
        assert_eq!(
            alter_sql(Dialect::Postgres, "s.t", std::slice::from_ref(&modify)).unwrap(),
            vec![
                "ALTER TABLE \"s\".\"t\" ALTER COLUMN \"a\" TYPE text USING \"a\"::text",
                "ALTER TABLE \"s\".\"t\" ALTER COLUMN \"a\" SET NOT NULL",
                "ALTER TABLE \"s\".\"t\" ALTER COLUMN \"a\" SET DEFAULT 0",
                "ALTER TABLE \"s\".\"t\" RENAME COLUMN \"a\" TO \"b\"",
            ]
        );
        assert_eq!(alter_sql(Dialect::Mysql, "t", std::slice::from_ref(&modify)).unwrap(), vec!["ALTER TABLE `t` CHANGE COLUMN `a` `b` text NOT NULL DEFAULT 0"]);
        assert!(alter_sql(Dialect::Sqlite, "t", &[modify]).unwrap_err().to_string().starts_with("SQLite cannot change a column."));
        let drop = AlterOp::from_value(&json!({"op": "drop"}));
        assert_eq!(alter_sql(Dialect::Mysql, "t", &[drop]).unwrap_err().to_string(), "\"undefined\" is not a valid name.");
    }

    #[test]
    fn csv() {
        assert_eq!(parse_csv("\u{feff}a;b\n1;\"x;\"\"y\"\"\"\r\n\n2;3"), vec![vec!["a", "b"], vec!["1", "x;\"y\""], vec!["2", "3"]]);
        assert_eq!(parse_csv("a,b\n1,2\n"), vec![vec!["a", "b"], vec!["1", "2"]]);
        assert_eq!(parse_csv("a\tb\n1\t2"), vec![vec!["a", "b"], vec!["1", "2"]]);
        let names = vec!["a".to_string(), "b".to_string()];
        assert_eq!(to_csv(&names, &[vec![json!("x,y"), json!(null)], vec![json!(1.5), json!(true)]]), "a,b\n\"x,y\",\n1.5,true\n");
        assert_eq!(to_json(&names, &[vec![json!(1.0), json!("q")]]), "[\n  {\n    \"a\": 1,\n    \"b\": \"q\"\n  }\n]\n");
        assert_eq!(to_json(&names, &[]), "[]\n");
    }

    #[tokio::test]
    async fn schema_of_sqlite() {
        let mut s = shop().await;
        let list = tables(&mut s, "database.sqlite").await.unwrap();
        assert_eq!(list.iter().map(|t| (t.name.as_str(), t.kind.as_str())).collect::<Vec<_>>(), [("loose", "table"), ("posts", "table"), ("users", "table"), ("v", "view")]);
        let cols = columns(&mut s, "", "posts").await.unwrap();
        assert!(cols[0].primary && cols[0].auto);
        assert_eq!(cols[1].fk, Some(Fk { table: "users".into(), column: "id".into() }));
        assert_eq!(cols[2].default.as_deref(), Some("'x'"));
        assert!(cols[2].nullable && !cols[1].nullable);
        let users = columns(&mut s, "", "users").await.unwrap();
        assert!(users[1].unique);
        assert_eq!(users[1].max_length, Some(190.0));
        assert_eq!(users[1].data_type, "varchar");
        let v = serde_json::to_value(&users[1]).unwrap();
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["name", "type", "dataType", "nullable", "default", "primary", "unique", "auto", "maxLength"]);
        let idx = indexes(&mut s, "", "posts").await.unwrap();
        assert_eq!(idx[0].name, "PRIMARY");
        assert_eq!(serde_json::to_value(&idx[0]).unwrap(), json!({"name": "PRIMARY", "unique": true, "primary": true, "columns": ["id"]}));
        assert!(idx.iter().any(|i| i.name == "posts_user" && i.columns == ["user_id"]));
        assert_eq!(columns(&mut s, "", "nope").await.unwrap_err().to_string(), "Table nope was not found.");
        let mut list = tables(&mut s, "").await.unwrap();
        exact_counts(&mut s, "", &mut list).await;
        assert_eq!(list.iter().find(|t| t.name == "users").unwrap().rows, Some(2.0));
        assert_eq!(list.iter().find(|t| t.name == "v").unwrap().rows, None);
    }

    #[tokio::test]
    async fn rows_and_edits() {
        let mut s = shop().await;
        let filters = vec![Filter::from_value(&json!({"column": "name", "op": "contains", "value": "o"}))];
        let page = rows(&mut s, "", "users", &RowsOptions { page: 0.0, size: 50.0, sort: Some("id".into()), desc: true, filters }).await.unwrap();
        assert_eq!(page["total"], json!(1.0));
        assert_eq!(page["rows"], json!([[2, "b@x", "Bob"]]));
        assert_eq!(page["key"], json!(["id"]));
        let keys: Vec<&String> = page.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["columns", "key", "rows", "names", "total", "page", "size"]);
        // A table without a key is edited through its rowid.
        insert_row(&mut s, "", "loose", &json!({"a": "x", "b": 1}).as_object().unwrap().clone()).await.unwrap();
        let page = rows(&mut s, "", "loose", &RowsOptions { page: 0.0, size: 10.0, ..Default::default() }).await.unwrap();
        assert_eq!(page["names"], json!(["__rv_rowid", "a", "b"]));
        let key = json!({"__rv_rowid": page["rows"][0][0]}).as_object().unwrap().clone();
        assert_eq!(update_row(&mut s, "", "loose", &key, &json!({"b": 2}).as_object().unwrap().clone()).await.unwrap(), Some(1));
        let gone = json!({"__rv_rowid": 99}).as_object().unwrap().clone();
        let e = update_row(&mut s, "", "loose", &gone, &json!({"b": 2}).as_object().unwrap().clone()).await.unwrap_err();
        assert_eq!(e.downcast_ref::<super::super::errors::DbError>().unwrap().status, 409);
        assert_eq!(delete_rows(&mut s, "", "loose", &[key]).await.unwrap(), 1);
        assert_eq!(insert_row(&mut s, "", "users", &json!({"nope": 1}).as_object().unwrap().clone()).await.unwrap_err().to_string(), "Unknown column nope.");
        let bad = vec![Filter::from_value(&json!({"column": "id", "op": "~"}))];
        assert_eq!(rows(&mut s, "", "users", &RowsOptions { page: 0.0, size: 10.0, filters: bad, ..Default::default() }).await.unwrap_err().to_string(), "Unknown filter \"~\".");
        assert_eq!(delete_rows(&mut s, "", "users", &[]).await.unwrap_err().to_string(), "Pick rows to delete.");
    }

    #[tokio::test]
    async fn dump_and_import() {
        let mut s = shop().await;
        let text = dump(&mut s, "database.sqlite", None).await.unwrap();
        assert!(text.starts_with("-- Runverse SQL dump of database.sqlite (sqlite), "));
        assert!(text.contains("PRAGMA foreign_keys=OFF;\nBEGIN;"));
        assert!(text.contains("INSERT INTO \"users\" (\"id\", \"email\", \"name\") VALUES\n(1, 'a@x', 'Ann'),\n(2, 'b@x', 'Bob');"));
        assert!(text.contains("CREATE INDEX posts_user ON posts (user_id);"));
        assert!(text.contains("CREATE VIEW v AS SELECT * FROM users;"));
        assert!(text.ends_with("COMMIT;\n"));
        // The dump loads into an empty database.
        let mut fresh = SqliteSession::local(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        fresh.script(&text).await.unwrap();
        assert_eq!(tables(&mut fresh, "").await.unwrap().len(), 4);

        let out = import_csv(&mut s, "", "users", "id,email,name,extra\n9,c@x,Cy,1\n10,d@x,,2\n", true).await.unwrap();
        assert_eq!(out, json!({"inserted": 2, "skippedColumns": ["extra"]}));
        let r = exec(&mut s, "SELECT id, name FROM users WHERE email = 'd@x'").await.unwrap();
        // The id was left to SQLite (skipAuto); an empty TEXT stays an empty string.
        assert_eq!(r.rows, vec![vec![json!(4), json!("")]]);
        assert!(import_csv(&mut s, "", "users", "x\n1", false).await.unwrap_err().to_string().starts_with("None of the CSV columns (x)"));
        // A failing chunk rolls everything back.
        assert!(import_csv(&mut s, "", "users", "email\na@x", false).await.is_err());
        assert!(exec(&mut s, "BEGIN").await.is_ok());
    }
}
