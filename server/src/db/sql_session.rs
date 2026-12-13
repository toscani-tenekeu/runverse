//! One way to run SQL on MariaDB, PostgreSQL and SQLite (port of `api/src/db/sql-session.ts`): a session
//! runs statements and returns rows as arrays of JSON cells.

use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use futures::StreamExt;
use mysql_async::prelude::Queryable;
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};

use super::clients;
use super::engines::SQLITE_DIR;
use super::errors::fail;
use super::files::WorkspaceFiles;
use crate::config::js_fmt;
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

/// The result of one statement (`Result` in the TS), in the TS key order.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct QueryResult {
    pub statement: String,
    pub columns: Vec<String>,
    /// Column types as the driver reports them (for alignment and export).
    pub types: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    /// More rows existed than the limit allowed.
    pub truncated: bool,
    /// Rows changed by INSERT/UPDATE/DELETE.
    pub affected: Option<i64>,
    pub ms: u64,
}

/// `RV_DB_MAX_ROWS` (5000).
pub static MAX_ROWS: LazyLock<usize> = LazyLock::new(|| crate::config::env_number("RV_DB_MAX_ROWS", 5000.0).max(0.0) as usize);

/// An open session on one database.
#[async_trait::async_trait]
pub trait Session: Send {
    fn dialect(&self) -> Dialect;
    /// Runs one statement with parameters, keeping at most `limit` rows.
    async fn run(&mut self, sql: &str, params: &[Value], limit: usize) -> anyhow::Result<QueryResult>;
    /// Runs a whole script at once (imports).
    async fn script(&mut self, sql: &str) -> anyhow::Result<()>;
    /// Quotes a value as an SQL literal (dumps).
    fn literal(&self, v: &Value) -> String;
    async fn close(&mut self) -> anyhow::Result<()>;
}

/// `s.run(sql)`: no parameters, the default limit.
pub async fn exec(s: &mut dyn Session, sql: &str) -> anyhow::Result<QueryResult> {
    s.run(sql, &[], *MAX_ROWS).await
}

/// `cell` for values that are already JSON: objects and arrays become their JSON text, as
/// `JSON.stringify` printed them. (Each session turns driver values into cells itself: dates as the
/// database wrote them, bytes as `\x` + hex, big numbers as strings.)
pub fn cell(v: Value) -> Value {
    match v {
        Value::Array(_) | Value::Object(_) => Value::String(String::from_utf8_lossy(&crate::error::to_js_json(&v)).into_owned()),
        other => other,
    }
}

/// Bytes as the TS showed a Buffer: `\x` + lower-case hex.
pub fn hex_cell(b: &[u8]) -> Value {
    Value::String(format!("\\x{}", crate::util::hex(b)))
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

static QUERY_LIKE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(\(\s*)*(select|with|table|values|show|explain|describe|desc|pragma)\b").expect("regex"));

pub async fn open_session(app: &AppState, engine: SqlEngine, ws: &str, db: &str, timeout: Option<Duration>) -> anyhow::Result<Box<dyn Session>> {
    let timeout = timeout.unwrap_or(*clients::QUERY_TIMEOUT);
    match engine {
        SqlEngine::Mariadb => {
            let database = (!db.is_empty()).then_some(db);
            let conn = clients::mysql_connection(app, ws, database, false, Some(timeout)).await?;
            Ok(Box::new(MysqlSession { conn: Some(conn), app: app.clone(), ws: ws.to_string(), db: db.to_string(), timeout }))
        }
        SqlEngine::Postgres => {
            let client = clients::pg_client(app, ws, if db.is_empty() { "app" } else { db }, Some(timeout)).await?;
            Ok(Box::new(PgSession { client, timeout }))
        }
        SqlEngine::Sqlite => {
            let name = if db.is_empty() { "database.sqlite" } else { db };
            let conn = clients::sqlite_open(app, ws, name).await?;
            let rel = format!("{SQLITE_DIR}/{name}");
            let files = app.db.files();
            // Without direct access to the folder, clients::sqlite_open copied the file in: it goes
            // back when something changed (the TS `save()`), and the copy is removed on close.
            let copy = match files.local_path(ws, &rel) {
                Some(_) => None,
                None => Some(Copy { files, ws: ws.to_string(), rel, path: conn.path().filter(|p| !p.is_empty()).map(PathBuf::from) }),
            };
            Ok(Box::new(SqliteSession::new(conn, copy)?))
        }
    }
}

// ---- MariaDB ----

struct MysqlSession {
    /// None once a timed-out query destroyed the connection.
    conn: Option<mysql_async::Conn>,
    app: AppState,
    ws: String,
    db: String,
    timeout: Duration,
}

/// A server error keeps only the server's own message (as mysql2 reported it); anything else stays as it is.
fn mysql_err(e: mysql_async::Error) -> anyhow::Error {
    match e {
        mysql_async::Error::Server(s) => anyhow::anyhow!(s.message),
        other => other.into(),
    }
}

/// mysql2 column type ids → coarse names for the grid.
fn mysql_type(t: u8) -> &'static str {
    match t {
        1 | 2 | 3 | 8 | 9 | 13 | 16 => "int",
        0 | 4 | 5 | 246 => "number",
        7 | 10 | 11 | 12 | 14 => "date",
        245 => "json",
        _ => "text",
    }
}

/// A text-protocol value as mysql2 typed it (dateStrings, supportBigNumbers + bigNumberStrings,
/// decimalNumbers false), then `cell`.
fn mysql_cell(v: &mysql_async::Value, t: u8, charset: u16) -> Value {
    let bytes = match v {
        mysql_async::Value::NULL => return Value::Null,
        mysql_async::Value::Bytes(b) => b.as_slice(),
        // The text protocol only sends bytes; other variants come from binary rows.
        other => return Value::String(other.as_sql(true).trim_matches('\'').to_string()),
    };
    let text = || String::from_utf8_lossy(bytes).into_owned();
    match t {
        // TINY, SHORT, LONG, INT24, YEAR: numbers.
        1 | 2 | 3 | 9 | 13 => text().trim().parse::<i64>().map(Value::from).unwrap_or_else(|_| Value::String(text())),
        // FLOAT, DOUBLE: numbers.
        4 | 5 => js_float(&text()),
        // BIT and GEOMETRY come as buffers.
        16 | 255 => hex_cell(bytes),
        // JSON: parsed by mysql2, then printed again by `cell`.
        245 => match serde_json::from_slice::<Value>(bytes) {
            Ok(v) => cell(v),
            Err(_) => Value::String(text()),
        },
        // Strings and blobs: binary when the character set is `binary` (63).
        15 | 247..=254 if charset == 63 => hex_cell(bytes),
        _ => Value::String(text()),
    }
}

/// `SqlString.escape` (the mysql2 client-side quoting).
pub fn mysql_escape(v: &Value) -> String {
    match v {
        Value::Null => "NULL".into(),
        Value::Bool(b) => if *b { "true" } else { "false" }.into(),
        Value::Number(n) => num_text(n),
        Value::String(s) => mysql_escape_string(s),
        // arrayToList: nested arrays become groups.
        Value::Array(a) => a
            .iter()
            .map(|x| match x {
                Value::Array(_) => format!("({})", mysql_escape(x)),
                _ => mysql_escape(x),
            })
            .collect::<Vec<_>>()
            .join(", "),
        // objectToValues: `key` = value pairs (stringifyObjects is off).
        Value::Object(m) => m.iter().map(|(k, x)| format!("{} = {}", mysql_escape_id(k), mysql_escape(x))).collect::<Vec<_>>().join(", "),
    }
}

/// `String(n)` for a JSON number.
pub fn num_text(n: &serde_json::Number) -> String {
    match n.as_i64() {
        Some(i) => i.to_string(),
        None => n.as_u64().map(|u| u.to_string()).unwrap_or_else(|| js_fmt(n.as_f64().unwrap_or(f64::NAN))),
    }
}

fn mysql_escape_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        match c {
            '\0' => out.push_str("\\0"),
            '\u{8}' => out.push_str("\\b"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{1a}' => out.push_str("\\Z"),
            '"' => out.push_str("\\\""),
            '\'' => out.push_str("\\'"),
            '\\' => out.push_str("\\\\"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// `SqlString.escapeId`.
fn mysql_escape_id(s: &str) -> String {
    format!("`{}`", s.replace('`', "``").replace('.', "`.`"))
}

/// `SqlString.format`: each `?` takes the next value, `??` an identifier; quotes are not looked at
/// (kept as mysql2 does it).
pub fn mysql_format(sql: &str, values: &[Value]) -> String {
    if values.is_empty() {
        return sql.to_string();
    }
    let mut out = String::with_capacity(sql.len() + values.len() * 8);
    let bytes = sql.as_bytes();
    let (mut chunk, mut i, mut vi) = (0usize, 0usize, 0usize);
    while i < bytes.len() && vi < values.len() {
        if bytes[i] != b'?' {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i] == b'?' {
            i += 1;
        }
        let len = i - start;
        if len > 2 {
            continue;
        }
        let v = &values[vi];
        let text = if len == 2 {
            match v {
                Value::Array(a) => a.iter().map(|x| mysql_escape_id(&value_text(x))).collect::<Vec<_>>().join(", "),
                other => mysql_escape_id(&value_text(other)),
            }
        } else {
            mysql_escape(v)
        };
        out.push_str(&sql[chunk..start]);
        out.push_str(&text);
        chunk = i;
        vi += 1;
    }
    if chunk == 0 {
        return sql.to_string();
    }
    out.push_str(&sql[chunk..]);
    out
}

/// `String(v)` for a JSON value.
pub fn value_text(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => num_text(n),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { value_text(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

impl MysqlSession {
    async fn query(conn: &mut mysql_async::Conn, sql: String, limit: usize, started: Instant) -> anyhow::Result<QueryResult> {
        let mut rows: Vec<Vec<Value>> = Vec::new();
        let (mut columns, mut types, mut kinds): (Vec<String>, Vec<String>, Vec<(u8, u16)>) = (vec![], vec![], vec![]);
        let (mut affected, mut truncated, mut is_rows) = (None, false, false);
        let mut res = conn.query_iter(sql.as_str()).await.map_err(mysql_err)?;
        loop {
            let cols = res.columns().map(|c| c.to_vec()).unwrap_or_default();
            if cols.is_empty() {
                // INSERT/UPDATE report no fields, only an OK packet.
                affected = Some(res.affected_rows() as i64);
            } else {
                is_rows = true;
                columns = cols.iter().map(|c| c.name_str().into_owned()).collect();
                kinds = cols.iter().map(|c| (c.column_type() as u8, c.character_set())).collect();
                types = kinds.iter().map(|(t, _)| mysql_type(*t).to_string()).collect();
            }
            while let Some(row) = res.next().await.map_err(mysql_err)? {
                if rows.len() < limit {
                    let values = row.unwrap();
                    rows.push(values.iter().enumerate().map(|(i, v)| kinds.get(i).map_or(Value::Null, |(t, cs)| mysql_cell(v, *t, *cs))).collect());
                } else {
                    truncated = true;
                }
            }
            if res.is_empty() {
                break;
            }
        }
        Ok(QueryResult { statement: String::new(), columns: if is_rows { columns } else { vec![] }, types, rows, truncated, affected, ms: elapsed_ms(started) })
    }
}

#[async_trait::async_trait]
impl Session for MysqlSession {
    fn dialect(&self) -> Dialect {
        Dialect::Mysql
    }

    async fn run(&mut self, sql: &str, params: &[Value], limit: usize) -> anyhow::Result<QueryResult> {
        let started = Instant::now();
        let Some(conn) = self.conn.as_mut() else {
            return fail("The connection was closed after a query took too long. Try again.", 408);
        };
        let text = mysql_format(sql, params);
        let res = clients::with_timeout(Self::query(conn, text, limit, started), self.timeout + Duration::from_secs(2), "The query").await;
        match res {
            Ok(mut r) => {
                r.statement = sql.to_string();
                Ok(r)
            }
            Err(e) => {
                // A timed-out query leaves the connection mid-reply: drop it.
                if e.downcast_ref::<super::errors::DbError>().is_some_and(|d| d.status == 408) {
                    self.conn = None;
                }
                Err(e)
            }
        }
    }

    async fn script(&mut self, sql: &str) -> anyhow::Result<()> {
        // A separate connection that accepts several statements at once.
        let database = (!self.db.is_empty()).then_some(self.db.as_str());
        let timeout = self.timeout.max(Duration::from_secs(120));
        let mut multi = clients::mysql_connection(&self.app, &self.ws, database, true, Some(timeout)).await?;
        let res = multi.query_drop(sql).await.map_err(mysql_err);
        let _ = multi.disconnect().await;
        res
    }

    fn literal(&self, v: &Value) -> String {
        match v {
            Value::Null => "NULL".into(),
            Value::Bool(b) => if *b { "1" } else { "0" }.into(),
            other => mysql_escape(other),
        }
    }

    async fn close(&mut self) -> anyhow::Result<()> {
        if let Some(conn) = self.conn.take() {
            let _ = conn.disconnect().await;
        }
        Ok(())
    }
}

// ---- PostgreSQL ----

struct PgSession {
    client: tokio_postgres::Client,
    timeout: Duration,
}

/// A database error keeps only the server's message (as pg reported it); anything else stays as it is.
fn pg_err(e: tokio_postgres::Error) -> anyhow::Error {
    match e.as_db_error() {
        Some(d) => anyhow::anyhow!(d.message().to_string()),
        None => e.into(),
    }
}

/// pg's `escapeLiteral`.
pub fn pg_escape_literal(s: &str) -> String {
    let mut out = String::from("'");
    let mut backslash = false;
    for c in s.chars() {
        match c {
            '\'' => out.push_str("''"),
            '\\' => {
                out.push_str("\\\\");
                backslash = true;
            }
            c => out.push(c),
        }
    }
    out.push('\'');
    if backslash { format!(" E{out}") } else { out }
}

/// A parameter as pg sent it (text, typed by the server): an untyped literal, which PostgreSQL types
/// from its context exactly like an untyped parameter.
fn pg_param(v: &Value) -> String {
    match v {
        Value::Null => "NULL".into(),
        Value::Bool(b) => pg_escape_literal(if *b { "true" } else { "false" }),
        Value::Number(n) => pg_escape_literal(&num_text(n)),
        Value::String(s) => pg_escape_literal(s),
        // Arrays as PostgreSQL array literals, objects as JSON (pg's prepareValue).
        Value::Array(a) => pg_escape_literal(&pg_array_literal(a)),
        Value::Object(_) => pg_escape_literal(&String::from_utf8_lossy(&crate::error::to_js_json(v))),
    }
}

fn pg_array_literal(a: &[Value]) -> String {
    let items: Vec<String> = a
        .iter()
        .map(|x| match x {
            Value::Null => "NULL".into(),
            Value::Array(inner) => pg_array_literal(inner),
            other => {
                let t = match other {
                    Value::Object(_) => String::from_utf8_lossy(&crate::error::to_js_json(other)).into_owned(),
                    o => value_text(o),
                };
                format!("\"{}\"", t.replace('\\', "\\\\").replace('"', "\\\""))
            }
        })
        .collect();
    format!("{{{}}}", items.join(","))
}

/// Puts the parameters into the statement in place of `$1`, `$2`… outside quotes, comments and
/// dollar-quoted bodies.
pub fn pg_inline(sql: &str, params: &[Value]) -> String {
    if params.is_empty() {
        return sql.to_string();
    }
    let b = sql.as_bytes();
    let mut out = String::with_capacity(sql.len() + params.len() * 8);
    let (mut i, mut last) = (0usize, 0usize);
    while i < b.len() {
        match b[i] {
            q @ (b'\'' | b'"') => {
                i += 1;
                while i < b.len() {
                    if b[i] == q {
                        if b.get(i + 1) == Some(&q) {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
                i += 1;
            }
            b'-' if b.get(i + 1) == Some(&b'-') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i = sql[i + 2..].find("*/").map_or(b.len(), |e| i + 2 + e + 2);
            }
            b'$' => {
                let digits = b[i + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
                if digits > 0 {
                    let n: usize = sql[i + 1..i + 1 + digits].parse().unwrap_or(0);
                    if let Some(v) = n.checked_sub(1).and_then(|k| params.get(k)) {
                        out.push_str(&sql[last..i]);
                        out.push_str(&pg_param(v));
                        last = i + 1 + digits;
                    }
                    i += 1 + digits;
                } else if let Some(tag) = dollar_tag(&sql[i..]) {
                    i = sql[i + tag.len()..].find(tag).map_or(b.len(), |e| i + tag.len() + e + tag.len());
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    out.push_str(&sql[last.min(sql.len())..]);
    out
}

/// `^\$[A-Za-z_]*\$`.
fn dollar_tag(s: &str) -> Option<&str> {
    let b = s.as_bytes();
    if b.first() != Some(&b'$') {
        return None;
    }
    let n = b[1..].iter().take_while(|c| c.is_ascii_alphabetic() || **c == b'_').count();
    (b.get(1 + n) == Some(&b'$')).then(|| &s[..n + 2])
}

fn pg_type(oid: u32) -> &'static str {
    match oid {
        20 | 21 | 23 | 26 => "int",
        700 | 701 | 1700 | 790 => "number",
        1082 | 1083 | 1114 | 1184 | 1266 => "date",
        114 | 3802 => "json",
        16 => "bool",
        _ => "text",
    }
}

/// `parseFloat` (NaN and Infinity print as null).
fn js_float(s: &str) -> Value {
    s.trim().parse::<f64>().ok().and_then(serde_json::Number::from_f64).map(Value::Number).unwrap_or(Value::Null)
}

/// A text value as pg-types parsed it (dates, JSON, intervals, int8 and numeric stay text), then `cell`.
fn pg_cell(text: Option<&str>, oid: u32) -> Value {
    let Some(s) = text else { return Value::Null };
    let array = |f: &dyn Fn(String) -> Value| cell(Value::Array(pg_array(s).into_iter().map(|x| x.map_or(Value::Null, f)).collect()));
    match oid {
        21 | 23 | 26 => s.trim().parse::<i64>().map(Value::from).unwrap_or_else(|_| Value::String(s.into())),
        700 | 701 => js_float(s),
        16 => Value::Bool(s == "t" || s == "true"),
        600 => point(s).map(|(x, y)| cell(json!({ "x": x, "y": y }))).unwrap_or_else(|| Value::String(s.into())),
        718 => circle(s).unwrap_or_else(|| Value::String(s.into())),
        // Arrays pg-types parses, printed again as JSON by `cell`.
        1005 | 1007 | 1028 => array(&|v| v.trim().parse::<i64>().map(Value::from).unwrap_or(Value::String(v))),
        1021 | 1022 => array(&|v| js_float(&v)),
        1000 => array(&|v| Value::Bool(v == "t" || v == "true")),
        // Text-like arrays (pg made Dates of the date arrays; they stay text here).
        1001 | 1002 | 1009 | 1014 | 1015 | 1016 | 1040 | 1041 | 1115 | 1182 | 1183 | 1185 | 1187 | 1231 | 1270 | 2951 | 791 | 199 | 3807 => {
            array(&Value::String)
        }
        _ => Value::String(s.into()),
    }
}

fn point(s: &str) -> Option<(f64, f64)> {
    let inner = s.trim().strip_prefix('(')?.strip_suffix(')')?;
    let (x, y) = inner.split_once(',')?;
    Some((x.trim().parse().ok()?, y.trim().parse().ok()?))
}

fn circle(s: &str) -> Option<Value> {
    let inner = s.trim().strip_prefix('<')?.strip_suffix('>')?;
    let (p, r) = inner.rsplit_once(',')?;
    let (x, y) = point(p)?;
    let radius: f64 = r.trim().parse().ok()?;
    Some(cell(json!({ "x": x, "y": y, "radius": radius })))
}

/// Elements of a PostgreSQL array literal (`{a,"b c",NULL}`); nested arrays are flattened.
fn pg_array(s: &str) -> Vec<Option<String>> {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    // An optional dimension prefix like [1:2]=
    if chars.first() == Some(&'[') {
        while i < chars.len() && chars[i] != '=' {
            i += 1;
        }
        i += 1;
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let (mut quoted, mut in_quotes, mut any) = (false, false, false);
    while i < chars.len() {
        let c = chars[i];
        if in_quotes {
            match c {
                '\\' if i + 1 < chars.len() => {
                    i += 1;
                    cur.push(chars[i]);
                }
                '"' => in_quotes = false,
                c => cur.push(c),
            }
        } else {
            match c {
                '{' | '}' | ',' => {
                    if any || quoted {
                        let null = !quoted && cur.trim().eq_ignore_ascii_case("NULL");
                        out.push(if null { None } else { Some(cur.trim_end().to_string()) });
                    }
                    cur.clear();
                    quoted = false;
                    any = false;
                }
                '"' => {
                    in_quotes = true;
                    quoted = true;
                }
                c if c.is_whitespace() && !any => {}
                c => {
                    cur.push(c);
                    any = true;
                }
            }
        }
        i += 1;
    }
    out
}

/// Statements that never return rows: no need to describe them first.
static NO_ROWS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(begin|commit|rollback|start\s+transaction|end|savepoint|release|set|reset|abort)\b").expect("regex"));
/// Command tags that carry a row count (pg's `rowCount`; the others give null).
static COUNTED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)^\s*(insert|update|delete|merge|copy|move|fetch|select)\b|^\s*create\b.*\b(table|materialized)\b.*\bas\b").expect("regex"));

impl PgSession {
    async fn query(&self, sql: &str, limit: usize, started: Instant) -> anyhow::Result<QueryResult> {
        // Column types: describe the statement first (the simple protocol reports names only).
        let oids: Option<Vec<u32>> = if NO_ROWS.is_match(sql) {
            None
        } else {
            // On failure the run below reports the same error, or works where describing could not.
            self.client.prepare(sql).await.ok().map(|st| st.columns().iter().map(|c| c.type_().oid()).collect())
        };
        let oid = |i: usize| oids.as_ref().and_then(|o| o.get(i)).copied().unwrap_or(25);
        let query_like = QUERY_LIKE.is_match(sql);
        let mut stream = std::pin::pin!(self.client.simple_query_raw(sql).await.map_err(pg_err)?);
        let (mut columns, mut rows, mut count, mut total) = (Vec::<String>::new(), Vec::<Vec<Value>>::new(), None::<u64>, 0usize);
        while let Some(msg) = stream.next().await {
            match msg.map_err(pg_err)? {
                tokio_postgres::SimpleQueryMessage::RowDescription(cols) => {
                    // A new result: the last one is what the TS reported.
                    columns = cols.iter().map(|c| c.name().to_string()).collect();
                    rows.clear();
                    total = 0;
                }
                tokio_postgres::SimpleQueryMessage::Row(r) => {
                    total += 1;
                    if rows.len() < limit {
                        rows.push((0..r.len()).map(|i| pg_cell(r.get(i), oid(i))).collect());
                    } else if query_like {
                        // The TS read only limit + 1 rows through a cursor: stop reading.
                        break;
                    }
                }
                tokio_postgres::SimpleQueryMessage::CommandComplete(n) => count = Some(n),
                _ => {}
            }
        }
        let types = (0..columns.len()).map(|i| pg_type(oid(i)).to_string()).collect();
        let affected = if query_like || !columns.is_empty() { None } else { count.filter(|_| COUNTED.is_match(sql)).map(|n| n as i64) };
        Ok(QueryResult { statement: sql.to_string(), columns, types, rows, truncated: total > limit, affected, ms: elapsed_ms(started) })
    }
}

#[async_trait::async_trait]
impl Session for PgSession {
    fn dialect(&self) -> Dialect {
        Dialect::Postgres
    }

    async fn run(&mut self, sql: &str, params: &[Value], limit: usize) -> anyhow::Result<QueryResult> {
        let started = Instant::now();
        let text = pg_inline(sql, params);
        let mut r = clients::with_timeout(self.query(&text, limit, started), self.timeout + Duration::from_secs(2), "The query").await?;
        r.statement = sql.to_string();
        Ok(r)
    }

    async fn script(&mut self, sql: &str) -> anyhow::Result<()> {
        self.client.batch_execute("SET statement_timeout = 120000").await.map_err(pg_err)?;
        // The simple protocol: several statements at once.
        self.client.batch_execute(sql).await.map_err(pg_err)
    }

    fn literal(&self, v: &Value) -> String {
        match v {
            Value::Null => "NULL".into(),
            Value::Number(n) => num_text(n),
            Value::Bool(b) => if *b { "TRUE" } else { "FALSE" }.into(),
            other => pg_escape_literal(&value_text(other)),
        }
    }

    async fn close(&mut self) -> anyhow::Result<()> {
        // Dropping the client ends its connection task.
        Ok(())
    }
}

// ---- SQLite: a file in /workspace/database ----

/// Where a copied-in SQLite file goes back to.
pub(crate) struct Copy {
    files: Arc<dyn WorkspaceFiles>,
    ws: String,
    rel: String,
    path: Option<PathBuf>,
}

pub(crate) struct SqliteSession {
    conn: Option<rusqlite::Connection>,
    copy: Option<Copy>,
    changed: bool,
}

static SQLITE_CHANGES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^\s*(insert|update|delete|replace|pragma)").expect("regex"));
static SQLITE_REAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"real|floa|doub|num|dec").expect("regex"));

fn sqlite_type(t: Option<&str>) -> &'static str {
    let s = t.unwrap_or("").to_lowercase();
    if s.contains("int") {
        "int"
    } else if SQLITE_REAL.is_match(&s) {
        "number"
    } else if s.contains("date") || s.contains("time") {
        "date"
    } else if s.contains("bool") {
        "bool"
    } else {
        "text"
    }
}

fn sqlite_param(v: &Value) -> rusqlite::types::Value {
    use rusqlite::types::Value as S;
    match v {
        Value::Null => S::Null,
        // node:sqlite refused booleans, objects and arrays (a crash); they are bound as 1/0 and JSON text here.
        Value::Bool(b) => S::Integer(*b as i64),
        Value::Number(n) => match n.as_i64() {
            Some(i) => S::Integer(i),
            None => S::Real(n.as_f64().unwrap_or(0.0)),
        },
        Value::String(s) => S::Text(s.clone()),
        other => S::Text(String::from_utf8_lossy(&crate::error::to_js_json(other)).into_owned()),
    }
}

fn sqlite_cell(v: rusqlite::types::ValueRef<'_>) -> Value {
    use rusqlite::types::ValueRef as R;
    match v {
        R::Null => Value::Null,
        R::Integer(i) => Value::from(i),
        R::Real(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        R::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        R::Blob(b) => hex_cell(b),
    }
}

/// One statement on a SQLite connection: (result, did it change data).
fn sqlite_run(conn: &rusqlite::Connection, sql: &str, params: &[Value], limit: usize) -> anyhow::Result<(QueryResult, bool)> {
    let started = Instant::now();
    let mut stmt = conn.prepare(sql)?;
    for (i, p) in params.iter().enumerate() {
        stmt.raw_bind_parameter(i + 1, sqlite_param(p))?;
    }
    let n = stmt.column_count();
    if n > 0 {
        let columns: Vec<String> = stmt.column_names().into_iter().map(String::from).collect();
        let types: Vec<String> = stmt.columns().map(|c| sqlite_type(c.decl_type()).to_string()).collect();
        let mut rows = Vec::new();
        let mut truncated = false;
        let mut it = stmt.raw_query();
        while let Some(r) = it.next()? {
            if rows.len() >= limit {
                truncated = true;
                break;
            }
            rows.push((0..n).map(|i| r.get_ref(i).map(sqlite_cell)).collect::<rusqlite::Result<Vec<_>>>()?);
        }
        // PRAGMAs and RETURNING can still change data.
        let changed = SQLITE_CHANGES.is_match(sql);
        return Ok((QueryResult { statement: sql.to_string(), columns, types, rows, truncated, affected: None, ms: elapsed_ms(started) }, changed));
    }
    let changes = stmt.raw_execute()?;
    Ok((QueryResult { statement: sql.to_string(), affected: Some(changes as i64), ms: elapsed_ms(started), ..Default::default() }, true))
}

impl SqliteSession {
    pub(crate) fn new(conn: rusqlite::Connection, copy: Option<Copy>) -> anyhow::Result<Self> {
        conn.execute_batch("PRAGMA foreign_keys = ON")?;
        Ok(SqliteSession { conn: Some(conn), copy, changed: false })
    }

    /// A session on a file the caller opened (tests).
    #[cfg(test)]
    pub(crate) fn local(conn: rusqlite::Connection) -> anyhow::Result<Self> {
        Self::new(conn, None)
    }

    async fn with_conn<T: Send + 'static>(&mut self, f: impl FnOnce(&rusqlite::Connection) -> anyhow::Result<T> + Send + 'static) -> anyhow::Result<T> {
        let Some(conn) = self.conn.take() else { anyhow::bail!("The database is closed.") };
        let (conn, res) = tokio::task::spawn_blocking(move || {
            let r = f(&conn);
            (conn, r)
        })
        .await?;
        self.conn = Some(conn);
        res
    }
}

#[async_trait::async_trait]
impl Session for SqliteSession {
    fn dialect(&self) -> Dialect {
        Dialect::Sqlite
    }

    async fn run(&mut self, sql: &str, params: &[Value], limit: usize) -> anyhow::Result<QueryResult> {
        let (sql, params) = (sql.to_string(), params.to_vec());
        let (r, changed) = self.with_conn(move |c| sqlite_run(c, &sql, &params, limit)).await?;
        self.changed |= changed;
        Ok(r)
    }

    async fn script(&mut self, sql: &str) -> anyhow::Result<()> {
        let sql = sql.to_string();
        let res = self.with_conn(move |c| c.execute_batch(&sql).map_err(Into::into)).await;
        self.changed = true;
        res
    }

    fn literal(&self, v: &Value) -> String {
        match v {
            Value::Null => "NULL".into(),
            Value::Number(n) => num_text(n),
            Value::Bool(b) => if *b { "1" } else { "0" }.into(),
            other => format!("'{}'", value_text(other).replace('\'', "''")),
        }
    }

    async fn close(&mut self) -> anyhow::Result<()> {
        let data = match (&self.copy, self.changed) {
            (Some(Copy { path: Some(path), .. }), true) => {
                // Fold any WAL back into the main file first.
                let path = path.clone();
                let _ = self.with_conn(|c| c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").map_err(Into::into)).await;
                Some(tokio::fs::read(path).await)
            }
            _ => None,
        };
        // The connection closes before its copy goes away.
        if let Some(conn) = self.conn.take() {
            let _ = tokio::task::spawn_blocking(move || drop(conn)).await;
        }
        let result = match (data, &self.copy) {
            (Some(Ok(bytes)), Some(c)) => c.files.write(&c.ws, &c.rel, bytes, 0o644).await,
            (Some(Err(e)), _) => Err(e.into()),
            _ => Ok(()),
        };
        if let Some(Copy { path: Some(path), .. }) = self.copy.take() {
            for suffix in ["", "-wal", "-shm"] {
                let mut p = path.clone().into_os_string();
                p.push(suffix);
                let _ = tokio::fs::remove_file(PathBuf::from(p)).await;
            }
        }
        result
    }
}

// ---- scripts ----

/// Splits a script into statements, keeping quotes, comments and PostgreSQL $tag$ bodies intact.
pub fn split_statements(sql: &str, dialect: Dialect) -> Vec<String> {
    let b = sql.as_bytes();
    let n = b.len();
    let mut out: Vec<&str> = Vec::new();
    let (mut start, mut i) = (0usize, 0usize);
    while i < n {
        let c = b[i];
        let d = b.get(i + 1).copied();
        if c == b'\'' || c == b'"' || c == b'`' {
            let q = c;
            i += 1;
            while i < n {
                if b[i] == b'\\' && dialect == Dialect::Mysql {
                    i += 2;
                    continue;
                }
                if b[i] == q {
                    if b.get(i + 1) == Some(&q) {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            i += 1;
        } else if (c == b'-' && d == Some(b'-')) || (c == b'#' && dialect == Dialect::Mysql) {
            while i < n && b[i] != b'\n' {
                i += 1;
            }
        } else if c == b'/' && d == Some(b'*') {
            i = sql[i + 2..].find("*/").map_or(n, |e| i + 2 + e + 2);
        } else if c == b'$' && dialect == Dialect::Postgres {
            match dollar_tag(&sql[i..]) {
                Some(tag) => i = sql[i + tag.len()..].find(tag).map_or(n, |e| i + tag.len() + e + tag.len()),
                None => i += 1,
            }
        } else if c == b';' {
            out.push(&sql[start..i]);
            i += 1;
            start = i;
        } else {
            i += 1;
        }
    }
    out.push(&sql[start.min(n)..]);
    out.into_iter().map(str::trim).filter(|s| !s.is_empty() && !only_comments(s)).map(String::from).collect()
}

/// `^(--[^\n]*\n?|#[^\n]*\n?|\/\*[\s\S]*?\*\/|\s)*$`.
fn only_comments(s: &str) -> bool {
    let mut rest = s;
    loop {
        rest = rest.trim_start();
        if rest.is_empty() {
            return true;
        }
        if let Some(r) = rest.strip_prefix("--").or_else(|| rest.strip_prefix('#')) {
            rest = r.find('\n').map_or("", |e| &r[e + 1..]);
        } else if let Some(r) = rest.strip_prefix("/*") {
            match r.find("*/") {
                Some(e) => rest = &r[e + 2..],
                None => return false,
            }
        } else {
            return false;
        }
    }
}

/// Runs the statements of the query editor one by one and stops at the first error:
/// `{ results, error }`, the error being `{ message, statement, index }`.
pub async fn run_script(s: &mut dyn Session, sql: &str, limit: usize) -> anyhow::Result<Value> {
    let statements = split_statements(sql, s.dialect());
    if statements.is_empty() {
        return fail("Write a query first.", 400);
    }
    if statements.len() > 200 {
        return fail("Run at most 200 statements at once (use Import for longer scripts).", 400);
    }
    let mut results: Vec<QueryResult> = Vec::new();
    for st in &statements {
        match s.run(st, &[], limit).await {
            Ok(r) => results.push(r),
            Err(e) => {
                let index = results.len();
                return Ok(json!({ "results": results, "error": { "message": e.to_string(), "statement": st, "index": index } }));
            }
        }
    }
    Ok(json!({ "results": results, "error": null }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sqlite() -> SqliteSession {
        SqliteSession::local(rusqlite::Connection::open_in_memory().unwrap()).unwrap()
    }

    #[test]
    fn splits_statements() {
        let s = split_statements("SELECT 1; SELECT 'a;b'; -- c;\nSELECT 2", Dialect::Mysql);
        assert_eq!(s, vec!["SELECT 1", "SELECT 'a;b'", "-- c;\nSELECT 2"]);
        assert_eq!(split_statements("select 'it''s;'; ;  ", Dialect::Sqlite), vec!["select 'it''s;'"]);
        assert_eq!(split_statements("SELECT 'a\\';b'; SELECT 3", Dialect::Mysql), vec!["SELECT 'a\\';b'", "SELECT 3"]);
        let pg = "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql; SELECT f()";
        assert_eq!(split_statements(pg, Dialect::Postgres), vec!["CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql", "SELECT f()"]);
        assert_eq!(split_statements("/* x; */ SELECT 1; # only\n", Dialect::Mysql), vec!["/* x; */ SELECT 1"]);
        assert!(split_statements("-- nothing\n/* here */", Dialect::Postgres).is_empty());
        // The splitter keeps `#` lines outside MySQL, but the final filter drops comment-only pieces of any dialect (as the TS did).
        assert_eq!(split_statements("SELECT 1 # x; SELECT 2", Dialect::Postgres), vec!["SELECT 1 # x", "SELECT 2"]);
        assert!(split_statements("# x", Dialect::Postgres).is_empty());
    }

    #[test]
    fn cells() {
        assert_eq!(cell(json!({"a": [1, 2]})), json!("{\"a\":[1,2]}"));
        assert_eq!(cell(json!(5)), json!(5));
        assert_eq!(hex_cell(&[0xab, 1]), json!("\\xab01"));
    }

    #[test]
    fn mysql_quoting() {
        assert_eq!(mysql_format("SELECT ? , ??", &[json!("a'b\n"), json!("t.c")]), "SELECT 'a\\'b\\n' , `t`.`c`");
        assert_eq!(mysql_format("x = ?", &[json!(null)]), "x = NULL");
        assert_eq!(mysql_format("? ?", &[json!(true)]), "true ?");
        assert_eq!(mysql_format("???", &[json!(1)]), "???");
        assert_eq!(mysql_format("a ?", &[]), "a ?");
        assert_eq!(mysql_escape(&json!([1, [2, "x"]])), "1, (2, 'x')");
        assert_eq!(mysql_escape(&json!(1.5)), "1.5");
    }

    #[test]
    fn pg_quoting() {
        assert_eq!(pg_escape_literal("it's"), "'it''s'");
        assert_eq!(pg_escape_literal("a\\b"), " E'a\\\\b'");
        assert_eq!(pg_inline("SELECT $1, '$1', \"$2\", $2 -- $1\n", &[json!(5), json!(null)]), "SELECT '5', '$1', \"$2\", NULL -- $1\n");
        assert_eq!(pg_inline("SELECT $$ $1 $$, $1", &[json!("x")]), "SELECT $$ $1 $$, 'x'");
        assert_eq!(pg_inline("SELECT $3", &[json!(1)]), "SELECT $3");
        assert_eq!(pg_param(&json!(["a", "b\"c", null])), " E'{\"a\",\"b\\\\\"c\",NULL}'");
    }

    #[test]
    fn pg_cells() {
        assert_eq!(pg_cell(Some("42"), 23), json!(42));
        assert_eq!(pg_cell(Some("9007199254740993"), 20), json!("9007199254740993"));
        assert_eq!(pg_cell(Some("t"), 16), json!(true));
        assert_eq!(pg_cell(Some("NaN"), 701), json!(null));
        assert_eq!(pg_cell(Some("{1,2,NULL}"), 1007), json!("[1,2,null]"));
        assert_eq!(pg_cell(Some("{a,\"b c\",\"d\\\"e\"}"), 1009), json!("[\"a\",\"b c\",\"d\\\"e\"]"));
        assert_eq!(pg_cell(Some("(1,2.5)"), 600), json!("{\"x\":1,\"y\":2.5}"));
        assert_eq!(pg_cell(Some("2024-01-01 10:00:00+00"), 1184), json!("2024-01-01 10:00:00+00"));
        assert_eq!(pg_cell(None, 25), json!(null));
        assert_eq!(pg_cell(Some("{}"), 1009), json!("[]"));
    }

    #[test]
    fn mysql_cells() {
        let b = |s: &str| mysql_async::Value::Bytes(s.as_bytes().to_vec());
        assert_eq!(mysql_cell(&b("12"), 3, 33), json!(12));
        assert_eq!(mysql_cell(&b("12345678901234567890"), 8, 33), json!("12345678901234567890"));
        assert_eq!(mysql_cell(&b("1.50"), 246, 33), json!("1.50"));
        assert_eq!(mysql_cell(&b("2.5"), 5, 33), json!(2.5));
        assert_eq!(mysql_cell(&b("2024-01-02 03:04:05"), 12, 33), json!("2024-01-02 03:04:05"));
        assert_eq!(mysql_cell(&b("ab"), 252, 63), json!("\\x6162"));
        assert_eq!(mysql_cell(&b("{\"a\": 1}"), 245, 33), json!("{\"a\":1}"));
        assert_eq!(mysql_cell(&mysql_async::Value::NULL, 3, 33), json!(null));
    }

    #[tokio::test]
    async fn sqlite_session_runs() {
        let mut s = sqlite();
        let r = s.run("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, price REAL, data BLOB, at DATETIME)", &[], 10).await.unwrap();
        assert_eq!(r.affected, Some(0));
        let r = s.run("INSERT INTO t (name, price, data) VALUES (?, ?, X'0102'), (?, ?, NULL)", &[json!("a"), json!(1.5), json!("b"), json!(2)], 10).await.unwrap();
        assert_eq!(r.affected, Some(2));
        let r = s.run("SELECT * FROM t ORDER BY id", &[], 1).await.unwrap();
        assert_eq!(r.columns, vec!["id", "name", "price", "data", "at"]);
        assert_eq!(r.types, vec!["int", "text", "number", "text", "date"]);
        assert_eq!(r.rows, vec![vec![json!(1), json!("a"), json!(1.5), json!("\\x0102"), json!(null)]]);
        assert!(r.truncated);
        assert_eq!(r.affected, None);
        let v = serde_json::to_value(&r).unwrap();
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["statement", "columns", "types", "rows", "truncated", "affected", "ms"]);
        s.script("CREATE TABLE u (x); INSERT INTO u VALUES (1);").await.unwrap();
        assert_eq!(s.literal(&json!("it's")), "'it''s'");
        assert_eq!(s.literal(&json!(true)), "1");
        s.close().await.unwrap();
    }

    #[tokio::test]
    async fn scripts_stop_at_the_first_error() {
        let mut s = sqlite();
        let out = run_script(&mut s, "SELECT 1 AS a; SELEC 2; SELECT 3", 10).await.unwrap();
        assert_eq!(out["results"].as_array().unwrap().len(), 1);
        assert_eq!(out["error"]["index"], json!(1));
        assert_eq!(out["error"]["statement"], json!("SELEC 2"));
        assert!(out["error"]["message"].as_str().unwrap().contains("syntax error"));
        let ok = run_script(&mut s, "SELECT 1", 10).await.unwrap();
        assert_eq!(ok["error"], Value::Null);
        let e = run_script(&mut s, " -- nothing", 10).await.unwrap_err();
        assert_eq!(e.to_string(), "Write a query first.");
    }
}
