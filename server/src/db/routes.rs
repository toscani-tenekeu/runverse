//! The Databases panel's routes under /api/ws/{id}/db (port of `api/src/db/routes.ts`). The workspace
//! guard (`workspace::guard_database_routes`) has already checked the workspace and its owner token.
//!
//! Errors go through the scope's own handler: every handler returns [`DbResult`]. Bodies: Fastify's
//! default parsers only (this scope was registered before the octet-stream parser), read with
//! `crate::body::parse_body` and the route's limit (imports: `MAX_IMPORT * 2`).
//!
//! The TS read `req.body.x` directly on most routes, so a request without a JSON object body crashed
//! with a TypeError (a 400 with V8's message); here such a body reads as `{}` and gets the route's own
//! "… is missing." message instead.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderValue, header};
use axum::response::Response;
use axum::routing::{get, post};
use serde_json::{Map, Value, json};

use super::clients::{mongo_client, redis_client, sqlite_files};
use super::commands::{self, Params};
use super::engines::{ENGINES, EngineId, SQLITE_FILE};
use super::errors::{DbResult, fail};
use super::samples::{DATASETS, Dataset, load_mongo_sample, load_redis_sample, load_sql_sample};
use super::sql_session::{MAX_ROWS, Session, SqlEngine, dialect_of, exec, open_session, run_script, value_text};
use super::{docker, manager, mock, mongo, redis, sql_ops};
use crate::body::{Parsed, Parsers, parse_body};
use crate::config::js_number;
use crate::error::json_response;
use crate::state::AppState;

/// Biggest import (CSV, SQL, JSON), bytes.
pub const MAX_IMPORT: usize = 20 * 1024 * 1024;
/// Timeout of the long SQL jobs (export, import, mock data, samples).
const LONG: Option<Duration> = Some(Duration::from_secs(120));

// ---- request ----

/// What a handler reads: path params, the query string (Fastify's parser: repeated keys give arrays)
/// and the body (`{}` when it is not a JSON object).
struct Req {
    app: AppState,
    params: HashMap<String, String>,
    query: Map<String, Value>,
    body: Map<String, Value>,
}

fn parse_query(q: Option<&str>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in url::form_urlencoded::parse(q.unwrap_or("").as_bytes()) {
        let v = Value::String(v.into_owned());
        match out.get_mut(k.as_ref()) {
            Some(Value::Array(a)) => a.push(v),
            Some(prev) => *prev = Value::Array(vec![prev.take(), v]),
            None => {
                out.insert(k.into_owned(), v);
            }
        }
    }
    out
}

async fn read(app: AppState, params: HashMap<String, String>, req: Request, limit: usize) -> anyhow::Result<Req> {
    let query = parse_query(req.uri().query());
    let (parts, body) = req.into_parts();
    // Fastify's parse errors reach the scope's handler, which answers 400 with their message.
    let body = match parse_body(&parts.headers, body, limit, Parsers::default()).await {
        Ok(Parsed::Json(Value::Object(m))) => m,
        Ok(_) => Map::new(),
        Err(e) => return fail(e.message, 400),
    };
    Ok(Req { app, params, query, body })
}

impl Req {
    fn ws(&self) -> anyhow::Result<String> {
        let id = self.params.get("id").cloned().unwrap_or_default();
        if !manager::is_ws_id(&id) {
            return fail("Unknown workspace.", 404);
        }
        Ok(id)
    }

    fn engine(&self) -> anyhow::Result<EngineId> {
        let e = self.params.get("engine").map_or("", String::as_str);
        match EngineId::parse(e) {
            Some(e) => Ok(e),
            None => fail(format!("Unknown database engine \"{e}\"."), 404),
        }
    }

    fn sql_engine(&self) -> anyhow::Result<SqlEngine> {
        let e = self.engine()?;
        sql_of(e).map_or_else(|| fail(format!("{} is not an SQL database.", e.name()), 400), Ok)
    }

    fn b(&self, k: &str) -> Option<&Value> {
        self.body.get(k)
    }

    fn q(&self, k: &str) -> Option<&Value> {
        self.query.get(k)
    }

    /// `opt(req.body.db) || 'app'`.
    fn mongo_db(&self) -> String {
        opt(self.b("db")).filter(|d| !d.is_empty()).unwrap_or_else(|| "app".into())
    }
}

fn sql_of(e: EngineId) -> Option<SqlEngine> {
    match e {
        EngineId::Mariadb => Some(SqlEngine::Mariadb),
        EngineId::Postgres => Some(SqlEngine::Postgres),
        EngineId::Sqlite => Some(SqlEngine::Sqlite),
        _ => None,
    }
}

/// `str(v, what, max)`: a non-empty string of at most `max` characters.
fn str_of(v: Option<&Value>, what: &str, max: usize) -> anyhow::Result<String> {
    match v {
        Some(Value::String(s)) if !s.is_empty() && s.encode_utf16().count() <= max => Ok(s.clone()),
        _ => fail(format!("{what} is missing."), 400),
    }
}

fn str256(v: Option<&Value>, what: &str) -> anyhow::Result<String> {
    str_of(v, what, 256)
}

fn opt(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(String::from)
}

/// `!!v`.
fn truthy(v: Option<&Value>) -> bool {
    sql_ops::truthy(v)
}

/// `Number(v ?? d)`.
fn num_or(v: Option<&Value>, d: f64) -> f64 {
    match v {
        None | Some(Value::Null) => d,
        Some(Value::Bool(b)) => *b as u8 as f64,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => js_number(s),
        Some(Value::Array(a)) => match a.as_slice() {
            [] => 0.0,
            [x] => num_or(Some(&Value::String(value_text(x))), 0.0),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// `rdb(v)`: `Number(v ?? 0) || 0`.
fn rdb(v: Option<&Value>) -> i64 {
    let n = num_or(v, 0.0);
    if n.is_nan() { 0 } else { n as i64 }
}

/// The database the person picked, or the engine's default one.
fn db_of(engine: SqlEngine, v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ if engine == SqlEngine::Sqlite => "database.sqlite".into(),
        _ => "app".into(),
    }
}

fn objects(v: Option<&Value>) -> Vec<Map<String, Value>> {
    v.and_then(Value::as_array).map(|a| a.iter().map(|x| x.as_object().cloned().unwrap_or_default()).collect()).unwrap_or_default()
}

fn object(v: Option<&Value>) -> Map<String, Value> {
    v.and_then(Value::as_object).cloned().unwrap_or_default()
}

fn ok(v: Value) -> anyhow::Result<Response> {
    Ok(json_response(200, &v))
}

fn done() -> anyhow::Result<Response> {
    ok(json!({ "ok": true }))
}

fn download(name: &str, kind: &str, body: String) -> anyhow::Result<Response> {
    let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') { c } else { '_' }).collect();
    let mut r = Response::new(axum::body::Body::from(body));
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_str(&format!("{kind}; charset=utf-8"))?);
    r.headers_mut().insert(header::CONTENT_DISPOSITION, HeaderValue::from_str(&format!("attachment; filename=\"{safe}\""))?);
    Ok(r)
}

// ---- SQL sessions ----

/// SQLite files are copied in and out, so changes to one file go one at a time.
static SQLITE_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = LazyLock::new(Default::default);

struct SqliteTurn {
    key: String,
    lock: Arc<tokio::sync::Mutex<()>>,
    _guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for SqliteTurn {
    fn drop(&mut self) {
        self._guard.take();
        let mut map = SQLITE_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        // The map and this turn hold the only references: nobody is waiting.
        if Arc::strong_count(&self.lock) <= 2 && map.get(&self.key).is_some_and(|l| Arc::ptr_eq(l, &self.lock)) {
            map.remove(&self.key);
        }
    }
}

async fn sqlite_turn(engine: SqlEngine, ws: &str, db: &str) -> Option<SqliteTurn> {
    if engine != SqlEngine::Sqlite {
        return None;
    }
    let key = format!("{ws}/{db}");
    let lock = SQLITE_LOCKS.lock().unwrap_or_else(|e| e.into_inner()).entry(key.clone()).or_default().clone();
    let guard = lock.clone().lock_owned().await;
    Some(SqliteTurn { key, lock, _guard: Some(guard) })
}

/// `withSession`: opens a session (one at a time per SQLite file), runs the body with `$s` bound to it,
/// and closes it whatever happened (a failing close wins, as the TS `finally` did).
macro_rules! with_session {
    ($app:expr, $engine:expr, $ws:expr, $db:expr, $timeout:expr, |$s:ident| $body:block) => {{
        let _turn = sqlite_turn($engine, &$ws, &$db).await;
        let mut session = open_session(&$app, $engine, &$ws, &$db, $timeout).await?;
        let result = {
            let $s: &mut dyn Session = &mut *session;
            async { $body }.await
        };
        let closed = session.close().await;
        let value = result?;
        closed?;
        value
    }};
}

// ---- overview and lifecycle ----

/// The body limit of the scope: the app's bodyLimit.
fn limit(app: &AppState) -> usize {
    app.config.body_limit
}

macro_rules! handler {
    ($name:ident, $limit:expr, |$r:ident| $body:block) => {
        async fn $name(State(app): State<AppState>, Path(p): Path<HashMap<String, String>>, req: Request) -> DbResult {
            let lim = $limit(&app);
            DbResult(
                async {
                    let $r = read(app, p, req, lim).await?;
                    $body
                }
                .await,
            )
        }
    };
}

fn import_limit(_: &AppState) -> usize {
    MAX_IMPORT * 2
}

handler!(overview, limit, |r| {
    let ws = r.ws()?;
    let docker = docker::available(&r.app).await;
    let o = manager::overview(&r.app, &ws).await?;
    // `{ ...o, docker, engines: o.engines, available }`: engines keeps its place.
    let mut m = o.as_object().cloned().unwrap_or_default();
    let engines = m.get("engines").cloned().unwrap_or(Value::Null);
    m.insert("docker".into(), json!(docker));
    m.insert("engines".into(), engines);
    let mut available = Vec::new();
    for e in ENGINES {
        available.push(json!({ "engine": e.as_str(), "name": e.name(), "added": r.app.db.store.record(&ws, e)?.is_some() }));
    }
    m.insert("available".into(), json!(available));
    ok(Value::Object(m))
});

handler!(start_all, limit, |r| {
    manager::start_dbs(&r.app, &r.ws()?).await?;
    done()
});

handler!(stop_all, limit, |r| {
    manager::stop_dbs(&r.app, &r.ws()?).await?;
    done()
});

handler!(env, limit, |r| {
    let ws = r.ws()?;
    manager::write_env(&r.app, &ws).await?;
    let path = opt(r.b("path")).unwrap_or_else(|| ".env".into());
    let content = manager::apply_dotenv(&r.app, &ws, &path).await?;
    ok(json!({ "path": path, "content": content }))
});

handler!(usage, limit, |r| {
    let e = r.engine()?;
    if e == EngineId::Sqlite {
        let data = r.app.db.files().read(&r.ws()?, SQLITE_FILE).await?;
        let mb = data.map_or(0, |d| d.len()) as f64 / 1_048_576.0;
        return ok(json!({ "disk": { "usedMb": crate::config::js_round(mb * 100.0) / 100.0, "sizeMb": null } }));
    }
    ok(manager::usage(&r.app, &r.ws()?, e).await?)
});

handler!(add, limit, |r| {
    let ws = r.ws()?;
    manager::add_engine(&r.app, &ws, r.engine()?).await?;
    Ok(json_response(202, &json!({ "ok": true })))
});

handler!(remove, limit, |r| {
    let e = r.engine()?;
    // The panel sends the engine id back as a typed confirmation.
    if r.b("confirm").and_then(Value::as_str) != Some(e.as_str()) {
        return fail(format!("Type {} to confirm.", e.as_str()), 400);
    }
    manager::remove_engine(&r.app, &r.ws()?, e).await?;
    done()
});

async fn lifecycle(r: Req, action: &str) -> anyhow::Result<Response> {
    let e = r.engine()?;
    if e == EngineId::Sqlite {
        return fail("SQLite has nothing to start: it is a file.", 400);
    }
    let ws = r.ws()?;
    match action {
        "start" => manager::start_engine(&r.app, &ws, e).await?,
        "stop" => manager::stop_engine(&r.app, &ws, e).await?,
        _ => manager::restart_engine(&r.app, &ws, e).await?,
    }
    done()
}

handler!(start_engine, limit, |r| { lifecycle(r, "start").await });
handler!(stop_engine, limit, |r| { lifecycle(r, "stop").await });
handler!(restart_engine, limit, |r| { lifecycle(r, "restart").await });

// ---- predefined commands ----

handler!(list_commands, limit, |r| { ok(commands::describe(r.engine()?)) });

handler!(run_command, limit, |r| {
    let ws = r.ws()?;
    let e = r.engine()?;
    let c = commands::find(e, r.params.get("cmd").map_or("", String::as_str))?;
    let params: Params = object(r.b("params")).into_iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k, value_text(&v))).collect();
    if let Some(engine) = sql_of(e) {
        let db = db_of(engine, r.b("db"));
        let statements = c.run(&params, &db)?;
        if statements.first().map(String::as_str) == Some("__reset__") {
            return ok(with_session!(r.app, engine, ws, db, None, |s| {
                let objs = s.run("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','view','trigger')", &[], *MAX_ROWS).await?.rows;
                exec(s, "PRAGMA foreign_keys = OFF").await?;
                for o in &objs {
                    let kind = o.first().map(value_text).unwrap_or_default().to_uppercase();
                    let name = o.get(1).map(value_text).unwrap_or_default().replace('"', "\"\"");
                    exec(s, &format!("DROP {kind} IF EXISTS \"{name}\"")).await?;
                }
                anyhow::Ok(json!({ "results": [], "error": null, "statements": [format!("-- dropped {} objects", objs.len())] }))
            }));
        }
        // The reset of MariaDB drops the database we are in: connect without one.
        let connect_to = if e == EngineId::Mariadb && c.id == "reset" { String::new() } else { db };
        return ok(with_session!(r.app, engine, ws, connect_to, None, |s| {
            let mut results = Vec::new();
            for st in &statements {
                results.push(s.run(st, &[], *MAX_ROWS).await?);
            }
            anyhow::Ok(json!({ "results": results, "error": null, "statements": statements }))
        }));
    }
    if e == EngineId::Mongo {
        let client = mongo_client(&r.app, &ws).await?;
        let db = r.mongo_db();
        let text = c.run(&params, &db)?.into_iter().next().unwrap_or_default();
        let reply = mongo::command(&client, &db, &text).await?;
        return ok(json!({ "reply": reply, "statements": [text] }));
    }
    let n = num_or(r.b("db"), 0.0);
    let mut conn = redis_client(&r.app, &ws, if n.is_nan() { 0 } else { n as i64 }).await?;
    let lines = c.run(&params, "0")?;
    let mut out = Vec::new();
    for line in &lines {
        out.push(redis::console(&mut conn, line).await?);
    }
    let reply = if out.len() == 1 { out[0]["reply"].clone() } else { Value::Array(out.iter().map(|o| o["reply"].clone()).collect()) };
    ok(json!({ "reply": reply, "statements": lines }))
});

// ---- SQL engines ----

handler!(schema, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.q("db"));
    if e == SqlEngine::Sqlite {
        let files = sqlite_files(&r.app, &ws).await?;
        if !files.contains(&db) {
            return ok(json!({ "databases": files, "tables": [], "missing": true }));
        }
    }
    let app = r.app.clone();
    ok(with_session!(r.app, e, ws, db, None, |s| { sql_ops::schema(&app, s, &ws, &db).await }))
});

handler!(rows, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.q("db"));
    let table = str256(r.q("table"), "The table")?;
    let filters: Vec<sql_ops::Filter> = match r.q("filters") {
        Some(f) if truthy(Some(f)) => match f.as_str().map(serde_json::from_str::<Value>) {
            Some(Ok(Value::Array(list))) => list.iter().map(sql_ops::Filter::from_value).collect(),
            _ => return fail("Bad filters.", 400),
        },
        _ => vec![],
    };
    let o = sql_ops::RowsOptions {
        page: num_or(r.q("page"), 0.0),
        size: num_or(r.q("size"), 50.0),
        sort: opt(r.q("sort")),
        desc: r.q("dir").and_then(Value::as_str) == Some("desc"),
        filters,
    };
    ok(with_session!(r.app, e, ws, db, None, |s| { sql_ops::rows(s, &db, &table, &o).await }))
});

fn affected(n: Option<i64>) -> Value {
    // `{ affected: undefined }` is `{}` once stringified.
    match n {
        Some(n) => json!({ "affected": n }),
        None => json!({}),
    }
}

handler!(insert_row, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.b("db"));
    let n = with_session!(r.app, e, ws, db, None, |s| {
        let table = str256(r.b("table"), "The table")?;
        sql_ops::insert_row(s, &db, &table, &object(r.b("values"))).await
    });
    ok(affected(n))
});

handler!(update_row, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.b("db"));
    let n = with_session!(r.app, e, ws, db, None, |s| {
        let table = str256(r.b("table"), "The table")?;
        sql_ops::update_row(s, &db, &table, &object(r.b("key")), &object(r.b("values"))).await
    });
    ok(affected(n))
});

handler!(delete_rows, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.b("db"));
    let n = with_session!(r.app, e, ws, db, None, |s| {
        let table = str256(r.b("table"), "The table")?;
        sql_ops::delete_rows(s, &db, &table, &objects(r.b("keys"))).await
    });
    ok(json!({ "affected": n }))
});

handler!(query, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.b("db"));
    let text = str_of(r.b("sql"), "The query", 1024 * 1024)?;
    // Math.min(Math.max(1, limit), MAX_ROWS); a NaN limit kept every row in the TS sessions.
    let n = num_or(r.b("limit"), 500.0);
    let limit = if n.is_nan() { *MAX_ROWS } else { n.max(1.0).min(*MAX_ROWS as f64).ceil() as usize };
    if truthy(r.b("explain")) {
        let prefix = match e {
            SqlEngine::Sqlite => "EXPLAIN QUERY PLAN ",
            SqlEngine::Postgres => "EXPLAIN (FORMAT TEXT, VERBOSE) ",
            SqlEngine::Mariadb => "EXPLAIN ",
        };
        let trimmed = text.trim();
        let body = trimmed.strip_suffix(';').unwrap_or(trimmed);
        let statement = format!("{prefix}{body}");
        return ok(with_session!(r.app, e, ws, db, None, |s| {
            let result = s.run(&statement, &[], limit).await?;
            anyhow::Ok(json!({ "results": [result], "error": null }))
        }));
    }
    ok(with_session!(r.app, e, ws, db, None, |s| { run_script(s, &text, limit).await }))
});

handler!(create_table, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.b("db"));
    let cols: Vec<sql_ops::ColumnDef> = r.b("columns").and_then(Value::as_array).map(|a| a.iter().map(sql_ops::ColumnDef::from_value).collect()).unwrap_or_default();
    let statement = sql_ops::create_table_sql(dialect_of(e), &str_of(r.b("name"), "The table name", 128)?, &cols)?;
    if !truthy(r.b("preview")) {
        with_session!(r.app, e, ws, db, None, |s| { exec(s, &statement).await });
    }
    ok(json!({ "statements": [statement] }))
});

handler!(alter_table, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.b("db"));
    let ops: Vec<sql_ops::AlterOp> = r.b("ops").and_then(Value::as_array).map(|a| a.iter().map(sql_ops::AlterOp::from_value).collect()).unwrap_or_default();
    let statements = sql_ops::alter_sql(dialect_of(e), &str256(r.b("table"), "The table")?, &ops)?;
    if statements.is_empty() {
        return fail("Nothing to change.", 400);
    }
    if !truthy(r.b("preview")) {
        with_session!(r.app, e, ws, db, None, |s| {
            for st in &statements {
                exec(s, st).await?;
            }
            anyhow::Ok(())
        });
    }
    ok(json!({ "statements": statements }))
});

handler!(drop_table, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.b("db"));
    let table = str256(r.b("table"), "The table")?;
    if r.b("confirm").and_then(Value::as_str) != Some(table.as_str()) {
        return fail(format!("Type {table} to confirm."), 400);
    }
    let kind = if truthy(r.b("view")) { "VIEW" } else { "TABLE" };
    let statement = format!("DROP {kind} {}{}", sql_ops::table_ref(dialect_of(e), &table)?, if e == SqlEngine::Postgres { " CASCADE" } else { "" });
    with_session!(r.app, e, ws, db, None, |s| {
        if e == SqlEngine::Mariadb {
            exec(s, "SET FOREIGN_KEY_CHECKS = 0").await?;
        }
        exec(s, &statement).await
    });
    ok(json!({ "statements": [statement] }))
});

static DB_SUFFIX: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"\.(sqlite3?|db)$").expect("regex"));

handler!(export, limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.q("db"));
    let format = r.q("format").map_or_else(|| "sql".to_string(), value_text);
    let table = opt(r.q("table"));
    if format == "sql" {
        let only: Option<Vec<String>> = table.clone().filter(|t| !t.is_empty()).map(|t| vec![t]);
        let text = with_session!(r.app, e, ws, db, LONG, |s| { sql_ops::dump(s, &db, only.as_deref()).await });
        let name = table.unwrap_or_else(|| DB_SUFFIX.replace(&db, "").into_owned());
        return download(&format!("{name}.sql"), "application/sql", text);
    }
    let Some(table) = table.filter(|t| !t.is_empty()) else {
        return fail("Pick a table to export as CSV or JSON.", 400);
    };
    let data = with_session!(r.app, e, ws, db, LONG, |s| { sql_ops::all_rows(s, &table).await });
    let named: Vec<String> = data.columns.iter().filter(|c| !c.starts_with("__rv_")).cloned().collect();
    if format == "csv" {
        download(&format!("{table}.csv"), "text/csv", sql_ops::to_csv(&named, &data.rows))
    } else {
        download(&format!("{table}.json"), "application/json", sql_ops::to_json(&named, &data.rows))
    }
});

handler!(import, import_limit, |r| {
    let ws = r.ws()?;
    let e = r.sql_engine()?;
    let db = db_of(e, r.b("db"));
    let text = str_of(r.b("text"), "The file", MAX_IMPORT)?;
    if r.b("format").and_then(Value::as_str) == Some("csv") {
        let skip_auto = truthy(r.b("skipAuto"));
        return ok(with_session!(r.app, e, ws, db, LONG, |s| {
            let table = str256(r.b("table"), "The table")?;
            sql_ops::import_csv(s, &db, &table, &text, skip_auto).await
        }));
    }
    with_session!(r.app, e, ws, db, LONG, |s| { s.script(&text).await });
    done()
});

handler!(mock_data, limit, |r| {
    let ws = r.ws()?;
    let e = r.engine()?;
    let count = num_or(r.b("count"), 100.0);
    if e == EngineId::Mongo {
        let client = mongo_client(&r.app, &ws).await?;
        let coll = str256(r.b("collection").filter(|v| !v.is_null()).or(r.b("table")), "The collection")?;
        return ok(mongo::mock(&client, &r.mongo_db(), &coll, count).await?);
    }
    let Some(engine) = sql_of(e) else {
        return fail(format!("Mock data is for tables and collections. Use Load sample data for {}.", e.name()), 400);
    };
    let db = db_of(engine, r.b("db"));
    ok(with_session!(r.app, engine, ws, db, LONG, |s| {
        let table = str256(r.b("table"), "The table")?;
        mock::mock_rows(s, &db, &table, count).await
    }))
});

handler!(sample, limit, |r| {
    let ws = r.ws()?;
    let e = r.engine()?;
    let pick: Vec<Dataset> = match r.b("datasets") {
        None | Some(Value::Null) => DATASETS.to_vec(),
        Some(Value::Array(a)) => a.iter().filter_map(|d| d.as_str().and_then(Dataset::parse)).collect(),
        Some(_) => vec![],
    };
    if pick.is_empty() && e != EngineId::Redis {
        return fail("Pick at least one dataset.", 400);
    }
    if e == EngineId::Redis {
        let n = num_or(r.b("db"), 0.0);
        let mut conn = redis_client(&r.app, &ws, if n.is_nan() { 0 } else { n as i64 }).await?;
        return ok(load_redis_sample(&mut conn).await?);
    }
    if e == EngineId::Mongo {
        let client = mongo_client(&r.app, &ws).await?;
        return ok(load_mongo_sample(&client.database(&r.mongo_db()), &pick).await?);
    }
    let Some(engine) = sql_of(e) else { return fail(format!("{} is not an SQL database.", e.name()), 400) };
    let db = db_of(engine, r.b("db"));
    ok(with_session!(r.app, engine, ws, db, LONG, |s| { load_sql_sample(s, &db, &pick).await }))
});

// ---- MongoDB ----

handler!(mongo_schema, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    ok(mongo::schema(&client).await?)
});

handler!(mongo_find, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let o = mongo::FindOptions {
        db: r.mongo_db(),
        collection: str256(r.b("collection"), "The collection")?,
        filter: opt(r.b("filter")),
        sort: opt(r.b("sort")),
        projection: opt(r.b("projection")),
        limit: Some(num_or(r.b("limit"), 50.0)),
        skip: Some(num_or(r.b("skip"), 0.0)),
    };
    ok(mongo::find(&client, &o).await?)
});

handler!(mongo_insert, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let coll = str256(r.b("collection"), "The collection")?;
    let doc = str_of(r.b("document"), "The document", MAX_IMPORT)?;
    ok(mongo::insert(&client, &r.mongo_db(), &coll, &doc).await?)
});

handler!(mongo_replace, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let coll = str256(r.b("collection"), "The collection")?;
    let id = r.b("id").cloned().unwrap_or(Value::Null);
    let doc = str_of(r.b("document"), "The document", MAX_IMPORT)?;
    ok(mongo::replace(&client, &r.mongo_db(), &coll, &id, &doc).await?)
});

handler!(mongo_remove, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let coll = str256(r.b("collection"), "The collection")?;
    let ids = r.b("ids").and_then(Value::as_array).cloned().unwrap_or_default();
    ok(mongo::remove(&client, &r.mongo_db(), &coll, &ids).await?)
});

handler!(mongo_create_collection, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let coll = str256(r.b("collection"), "The collection")?;
    mongo::create_collection(&client, &r.mongo_db(), &coll).await?;
    done()
});

handler!(mongo_drop_collection, limit, |r| {
    let coll = str256(r.b("collection"), "The collection")?;
    if r.b("confirm").and_then(Value::as_str) != Some(coll.as_str()) {
        return fail(format!("Type {coll} to confirm."), 400);
    }
    let client = mongo_client(&r.app, &r.ws()?).await?;
    mongo::drop_collection(&client, &r.mongo_db(), &coll).await?;
    done()
});

handler!(mongo_create_index, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let coll = str256(r.b("collection"), "The collection")?;
    let keys = str_of(r.b("keys"), "The keys", 4096)?;
    ok(mongo::create_index(&client, &r.mongo_db(), &coll, &keys, truthy(r.b("unique")), opt(r.b("name")).as_deref()).await?)
});

handler!(mongo_drop_index, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let coll = str256(r.b("collection"), "The collection")?;
    let name = str256(r.b("name"), "The index")?;
    mongo::drop_index(&client, &r.mongo_db(), &coll, &name).await?;
    done()
});

handler!(mongo_command, limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let text = str_of(r.b("command"), "The command", 64 * 1024)?;
    ok(json!({ "reply": mongo::command(&client, &r.mongo_db(), &text).await? }))
});

handler!(mongo_export, limit, |r| {
    let coll = str256(r.q("collection"), "The collection")?;
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let db = opt(r.q("db")).filter(|d| !d.is_empty()).unwrap_or_else(|| "app".into());
    download(&format!("{coll}.json"), "application/json", mongo::export_collection(&client, &db, &coll).await?)
});

handler!(mongo_import, import_limit, |r| {
    let client = mongo_client(&r.app, &r.ws()?).await?;
    let coll = str256(r.b("collection"), "The collection")?;
    let text = str_of(r.b("text"), "The file", MAX_IMPORT)?;
    ok(mongo::import_collection(&client, &r.mongo_db(), &coll, &text).await?)
});

// ---- Redis ----

handler!(redis_keys, limit, |r| {
    let mut conn = redis_client(&r.app, &r.ws()?, rdb(r.q("db"))).await?;
    let o = redis::ScanOptions { pattern: opt(r.q("pattern")), cursor: opt(r.q("cursor")), kind: opt(r.q("type")).filter(|t| !t.is_empty()), count: None };
    ok(redis::scan(&mut conn, &o).await?)
});

handler!(redis_get, limit, |r| {
    let mut conn = redis_client(&r.app, &r.ws()?, rdb(r.q("db"))).await?;
    ok(redis::get(&mut conn, &str_of(r.q("key"), "The key", 4096)?).await?)
});

handler!(redis_set, limit, |r| {
    let mut conn = redis_client(&r.app, &r.ws()?, rdb(r.b("db"))).await?;
    let o = redis::SetOptions {
        key: str_of(r.b("key"), "The key", 4096)?,
        kind: str256(r.b("type"), "The type")?,
        value: r.b("value").cloned().unwrap_or(Value::Null),
        ttl_seconds: match r.b("ttlSeconds") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(v) => Some(Some(num_or(Some(v), 0.0))),
        },
        create: truthy(r.b("create")),
    };
    redis::set(&mut conn, &o).await?;
    done()
});

handler!(redis_ttl, limit, |r| {
    let mut conn = redis_client(&r.app, &r.ws()?, rdb(r.b("db"))).await?;
    let key = str_of(r.b("key"), "The key", 4096)?;
    let seconds = match r.b("seconds") {
        Some(Value::Null) => None,
        // Number(undefined) is NaN.
        None => Some(f64::NAN),
        v => Some(num_or(v, f64::NAN)),
    };
    redis::ttl(&mut conn, &key, seconds).await?;
    done()
});

handler!(redis_rename, limit, |r| {
    let mut conn = redis_client(&r.app, &r.ws()?, rdb(r.b("db"))).await?;
    let key = str_of(r.b("key"), "The key", 4096)?;
    let to = str_of(r.b("to"), "The new name", 4096)?;
    redis::rename(&mut conn, &key, &to).await?;
    done()
});

handler!(redis_del, limit, |r| {
    let mut conn = redis_client(&r.app, &r.ws()?, rdb(r.b("db"))).await?;
    let keys: Vec<String> = r.b("keys").and_then(Value::as_array).map(|a| a.iter().map(value_text).collect()).unwrap_or_default();
    ok(json!({ "deleted": redis::del(&mut conn, &keys).await? }))
});

handler!(redis_command, limit, |r| {
    let mut conn = redis_client(&r.app, &r.ws()?, rdb(r.b("db"))).await?;
    ok(redis::console(&mut conn, &str_of(r.b("command"), "The command", 64 * 1024)?).await?)
});

handler!(redis_info, limit, |r| {
    let mut conn = redis_client(&r.app, &r.ws()?, rdb(r.q("db"))).await?;
    ok(redis::info(&mut conn, opt(r.q("section")).as_deref()).await?)
});

pub fn router(_app: &AppState) -> Router<AppState> {
    const B: &str = "/api/ws/{id}/db";
    let p = |s: &str| format!("{B}{s}");
    Router::new()
        .route(B, get(overview))
        .route(&p("/start"), post(start_all))
        .route(&p("/stop"), post(stop_all))
        .route(&p("/env"), post(env))
        .route(&p("/{engine}"), post(add).delete(remove))
        .route(&p("/{engine}/usage"), get(usage))
        .route(&p("/{engine}/start"), post(start_engine))
        .route(&p("/{engine}/stop"), post(stop_engine))
        .route(&p("/{engine}/restart"), post(restart_engine))
        .route(&p("/{engine}/commands"), get(list_commands))
        .route(&p("/{engine}/commands/{cmd}"), post(run_command))
        .route(&p("/{engine}/schema"), get(schema))
        .route(&p("/{engine}/rows"), get(rows).post(insert_row).patch(update_row).delete(delete_rows))
        .route(&p("/{engine}/query"), post(query))
        .route(&p("/{engine}/tables"), post(create_table).patch(alter_table).delete(drop_table))
        .route(&p("/{engine}/export"), get(export))
        .route(&p("/{engine}/import"), post(import))
        .route(&p("/{engine}/mock"), post(mock_data))
        .route(&p("/{engine}/sample"), post(sample))
        .route(&p("/mongo/schema"), get(mongo_schema))
        .route(&p("/mongo/find"), post(mongo_find))
        .route(&p("/mongo/docs"), post(mongo_insert).put(mongo_replace).delete(mongo_remove))
        .route(&p("/mongo/collections"), post(mongo_create_collection).delete(mongo_drop_collection))
        .route(&p("/mongo/indexes"), post(mongo_create_index).delete(mongo_drop_index))
        .route(&p("/mongo/command"), post(mongo_command))
        .route(&p("/mongo/export"), get(mongo_export))
        .route(&p("/mongo/import"), post(mongo_import))
        .route(&p("/redis/keys"), get(redis_keys))
        .route(&p("/redis/key"), get(redis_get).put(redis_set).delete(redis_del))
        .route(&p("/redis/ttl"), post(redis_ttl))
        .route(&p("/redis/rename"), post(redis_rename))
        .route(&p("/redis/command"), post(redis_command))
        .route(&p("/redis/info"), get(redis_info))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::body::Body as AxBody;
    use axum::http::{Request as HttpRequest, StatusCode};
    use tower::ServiceExt;

    use super::*;
    use crate::config::Config;

    fn app() -> AppState {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("runverse-dbroutes-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&dir).unwrap();
        AppState::new(Config::for_tests(dir)).unwrap()
    }

    async fn send(req: HttpRequest<AxBody>) -> (StatusCode, axum::http::HeaderMap, Value) {
        let a = app();
        let res = router(&a).with_state(a).oneshot(req).await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
        (status, headers, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn json_req(method: &str, uri: &str, body: Value) -> HttpRequest<AxBody> {
        HttpRequest::builder().method(method).uri(uri).header("content-type", "application/json").body(AxBody::from(body.to_string())).unwrap()
    }

    fn get_req(uri: &str) -> HttpRequest<AxBody> {
        HttpRequest::get(uri).body(AxBody::empty()).unwrap()
    }

    #[test]
    fn query_strings_and_numbers() {
        let q = parse_query(Some("a=1&b=x%20y&a=2"));
        assert_eq!(Value::Object(q), json!({"a": ["1", "2"], "b": "x y"}));
        assert_eq!(num_or(None, 50.0), 50.0);
        assert_eq!(num_or(Some(&json!("")), 50.0), 0.0);
        assert!(num_or(Some(&json!("x")), 50.0).is_nan());
        assert_eq!(rdb(Some(&json!("abc"))), 0);
        assert_eq!(rdb(Some(&json!("3"))), 3);
        assert_eq!(db_of(SqlEngine::Sqlite, None), "database.sqlite");
        assert_eq!(db_of(SqlEngine::Postgres, Some(&json!(""))), "app");
        assert_eq!(str_of(Some(&json!("")), "The table", 10).unwrap_err().to_string(), "The table is missing.");
        assert_eq!(str_of(Some(&json!("abc")), "The table", 2).unwrap_err().to_string(), "The table is missing.");
    }

    #[tokio::test]
    async fn checks_before_touching_a_database() {
        let (s, _, v) = send(get_req("/api/ws/w1/db/oracle/schema")).await;
        assert_eq!((s, v), (StatusCode::NOT_FOUND, json!({"message": "Unknown database engine \"oracle\"."})));
        let (s, _, v) = send(get_req("/api/ws/w1/db/redis/schema")).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Redis is not an SQL database."})));
        let (s, _, v) = send(get_req("/api/ws/w1/db/sqlite/rows")).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "The table is missing."})));
        let (s, _, v) = send(get_req("/api/ws/w1/db/sqlite/rows?table=t&filters=%7B")).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Bad filters."})));
        let (s, _, v) = send(get_req("/api/ws/-bad/db/sqlite/rows")).await;
        assert_eq!((s, v), (StatusCode::NOT_FOUND, json!({"message": "Unknown workspace."})));
        let (s, _, v) = send(json_req("DELETE", "/api/ws/w1/db/redis", json!({"confirm": "x"}))).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Type redis to confirm."})));
        let (s, _, v) = send(json_req("POST", "/api/ws/w1/db/sqlite/start", json!({}))).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "SQLite has nothing to start: it is a file."})));
        let (s, _, v) = send(json_req("POST", "/api/ws/w1/db/redis/mock", json!({}))).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Mock data is for tables and collections. Use Load sample data for Redis."})));
        let (s, _, v) = send(json_req("POST", "/api/ws/w1/db/sqlite/sample", json!({"datasets": ["nope"]}))).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Pick at least one dataset."})));
        let (s, _, v) = send(json_req("POST", "/api/ws/w1/db/postgres/tables", json!({"name": "t", "columns": [{"name": "id", "type": "int"}], "preview": true}))).await;
        assert_eq!((s, v), (StatusCode::OK, json!({"statements": ["CREATE TABLE \"t\" (\n  \"id\" int NOT NULL\n)"]})));
        let (s, _, v) = send(json_req("PATCH", "/api/ws/w1/db/mariadb/tables", json!({"table": "t", "ops": [], "preview": true}))).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Nothing to change."})));
        let (s, _, v) = send(json_req("DELETE", "/api/ws/w1/db/mongo/collections", json!({"collection": "c"}))).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Type c to confirm."})));
    }

    #[tokio::test]
    async fn bodies_and_commands() {
        let req = HttpRequest::post("/api/ws/w1/db/sqlite/query").header("content-type", "application/json").body(AxBody::from("{")).unwrap();
        let (s, _, v) = send(req).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Body is not valid JSON but content-type is set to 'application/json'"})));
        let req = HttpRequest::post("/api/ws/w1/db/sqlite/query").header("content-type", "application/octet-stream").body(AxBody::from("x")).unwrap();
        let (s, _, v) = send(req).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Unsupported Media Type: application/octet-stream"})));
        let (s, _, v) = send(json_req("POST", "/api/ws/w1/db/sqlite/query", json!({}))).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "The query is missing."})));
        // `/mongo/commands` is not a MongoDB route of its own: it is the engine route.
        let (s, _, v) = send(get_req("/api/ws/w1/db/mongo/commands")).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(v[0]["id"], "stats");
        let (s, _, v) = send(json_req("POST", "/api/ws/w1/db/redis/commands/nope", json!({}))).await;
        assert_eq!((s, v), (StatusCode::NOT_FOUND, json!({"message": "Unknown command."})));
        let (s, _, v) = send(json_req("POST", "/api/ws/w1/db/mariadb/commands/create-db", json!({"params": {"name": "1x"}}))).await;
        assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({"message": "Database name: use letters, digits and _ (start with a letter)."})));
    }

    #[test]
    fn downloads() {
        let r = download("my file?.sql", "application/sql", "x".into()).unwrap();
        assert_eq!(r.headers()["content-type"], "application/sql; charset=utf-8");
        assert_eq!(r.headers()["content-disposition"], "attachment; filename=\"my_file_.sql\"");
    }
}
