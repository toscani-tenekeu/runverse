//! Connections from the API to a workspace's databases over the workspace network, where the container names
//! resolve (port of `api/src/db/clients.ts`): mysql_async, tokio-postgres, rusqlite, mongodb, redis.
//!
//! MariaDB and PostgreSQL connections are opened per request; MongoDB and Redis keep a small client per
//! workspace, closed after two idle minutes. Dates and big numbers are the sessions' business (db/sql_session.rs
//! reads them as text, as the TS configured mysql2 and pg to).

use std::collections::HashMap;
use std::hash::Hash;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use mysql_async::prelude::Queryable;
use regex::Regex;

use super::engines::{EngineId, SQLITE_DIR, container_name};
use super::errors::{DbError, fail};
use super::files::WorkspaceFiles;
use super::manager::reachable;
use super::store::DbRecord;
use crate::config::js_round;
use crate::state::{AppState, WeakAppState};

/// `RV_DB_QUERY_TIMEOUT_MS` (15 s).
pub static QUERY_TIMEOUT: LazyLock<Duration> =
    LazyLock::new(|| Duration::from_millis(crate::config::env_number("RV_DB_QUERY_TIMEOUT_MS", 15_000.0).max(0.0) as u64));

/// A client kept between requests, with when it was last used.
pub struct Cached<T> {
    pub client: T,
    used: Instant,
    id: u64,
}

/// Open MongoDB and Redis clients by workspace (the TS `cache`, keys `<ws>/mongo` and `<ws>/redis/<db>`).
#[derive(Default)]
pub struct Clients {
    pub mongo: Mutex<HashMap<String, Cached<mongodb::Client>>>,
    pub redis: Mutex<HashMap<(String, i64), Cached<redis::aio::MultiplexedConnection>>>,
    next: AtomicU64,
}

/// A cached client is closed after this long without use.
const IDLE: Duration = Duration::from_secs(120);
/// Connection attempts give up after this long.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The workspace's record of `engine`, or 404.
fn need(app: &AppState, ws: &str, engine: EngineId) -> anyhow::Result<DbRecord> {
    match app.db.store.record(ws, engine)? {
        Some(r) => Ok(r),
        None => fail(format!("This workspace has no {} database. Add it first.", engine.as_str()), 404),
    }
}

// ---- MariaDB ----

/// A connection as root, to `database` (none: no default database). `multi`: the TS allowed several
/// statements per query only when asked; mysql_async always negotiates multi-statements, so the flag is
/// accepted for the callers' sake and the sessions split scripts themselves. Every statement of the connection
/// is limited by the server to `timeout` (default [`QUERY_TIMEOUT`]).
pub async fn mysql_connection(app: &AppState, ws: &str, database: Option<&str>, multi: bool, timeout: Option<Duration>) -> anyhow::Result<mysql_async::Conn> {
    let _ = multi;
    let r = need(app, ws, EngineId::Mariadb)?;
    reachable(app, ws, EngineId::Mariadb).await?;
    let opts = mysql_async::OptsBuilder::default()
        .ip_or_hostname(container_name(ws, EngineId::Mariadb))
        .tcp_port(3306)
        .user(Some("root"))
        .pass(Some(r.root_password))
        .db_name(database.filter(|d| !d.is_empty()))
        .prefer_socket(false)
        .init(vec!["SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci"]);
    let mut conn = match tokio::time::timeout(CONNECT_TIMEOUT, mysql_async::Conn::new(opts)).await {
        Ok(c) => c?,
        Err(_) => anyhow::bail!("connect ETIMEDOUT"),
    };
    // Server-side limit for every statement of this connection (MariaDB counts seconds).
    let ms = timeout.unwrap_or(*QUERY_TIMEOUT).as_millis() as f64;
    conn.query_drop(format!("SET SESSION max_statement_time = {}", (ms / 1000.0).ceil() as i64)).await?;
    Ok(conn)
}

// ---- PostgreSQL ----

/// A connection as `app` to `database` (the TS default is "app"), with `statement_timeout` = `timeout`.
pub async fn pg_client(app: &AppState, ws: &str, database: &str, timeout: Option<Duration>) -> anyhow::Result<tokio_postgres::Client> {
    let r = need(app, ws, EngineId::Postgres)?;
    reachable(app, ws, EngineId::Postgres).await?;
    let ms = timeout.unwrap_or(*QUERY_TIMEOUT).as_millis();
    let mut cfg = tokio_postgres::Config::new();
    cfg.host(container_name(ws, EngineId::Postgres))
        .port(5432)
        .user("app")
        .password(r.password)
        .dbname(if database.is_empty() { "app" } else { database })
        .connect_timeout(CONNECT_TIMEOUT)
        .application_name("runverse-panel")
        .options(format!("-c statement_timeout={ms}"));
    let (client, connection) = cfg.connect(tokio_postgres::NoTls).await?;
    // A dropped connection is reported by the query that was running.
    tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok(client)
}

// ---- SQLite: a file in /workspace/database ----

static SQLITE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,80}\.(sqlite|sqlite3|db)$").expect("sqlite regex"));

/// SQLite files of the workspace (in `database/`), sorted.
pub async fn sqlite_files(app: &AppState, ws: &str) -> anyhow::Result<Vec<String>> {
    let mut names: Vec<String> = app.db.files().list(ws, SQLITE_DIR).await?.into_iter().filter(|n| SQLITE_NAME.is_match(n)).collect();
    names.sort();
    Ok(names)
}

/// The copy of a workspace SQLite file the API works on when it cannot open the file in place.
struct Copy {
    path: PathBuf,
    rel: String,
    ws: String,
    files: Arc<dyn WorkspaceFiles>,
}

impl Copy {
    fn remove_sync(&self) {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let mut p = self.path.clone().into_os_string();
            p.push(suffix);
            let _ = std::fs::remove_file(p);
        }
    }
}

/// An open workspace SQLite file (the TS `{ db, save, close }`). Opened in place when the file access has a
/// local path; otherwise the file is copied in, used, and copied back by [`SqliteFile::save`].
pub struct SqliteFile {
    conn: Option<rusqlite::Connection>,
    copy: Option<Copy>,
}

impl SqliteFile {
    pub fn conn(&self) -> &rusqlite::Connection {
        self.conn.as_ref().expect("SQLite file used after close")
    }

    pub fn conn_mut(&mut self) -> &mut rusqlite::Connection {
        self.conn.as_mut().expect("SQLite file used after close")
    }

    /// The connection works on a copy (writes reach the workspace only through [`SqliteFile::save`]).
    pub fn is_copy(&self) -> bool {
        self.copy.is_some()
    }

    /// Writes a changed copy back to the workspace (nothing to do when opened in place).
    pub async fn save(&mut self) -> anyhow::Result<()> {
        let Some(copy) = &self.copy else { return Ok(()) };
        if let Some(c) = &self.conn {
            // Fold any WAL back into the main file first (an error: not in WAL mode).
            let _ = c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
        }
        let data = tokio::fs::read(&copy.path).await?;
        copy.files.write(&copy.ws, &copy.rel, data, 0o644).await
    }

    /// Closes the connection and removes the copy. Safe to call again.
    pub async fn close(&mut self) -> anyhow::Result<()> {
        if let Some(c) = self.conn.take() {
            c.close().map_err(|(_, e)| e)?;
        }
        if let Some(copy) = self.copy.take() {
            copy.remove_sync();
        }
        Ok(())
    }

    /// The bare connection. For a copy, the copy is unlinked right away: reads work, and SQLite refuses
    /// writes ("attempt to write a readonly database") instead of losing them.
    /// The connection and, for a copy, the copy's path, handed over without removing it: the caller
    /// then writes it back and removes it (the sql session does both on close).
    pub fn detach(mut self) -> (rusqlite::Connection, Option<std::path::PathBuf>) {
        let path = self.copy.take().map(|c| c.path.clone());
        (self.conn.take().expect("SQLite file used after close"), path)
    }

    pub fn into_connection(mut self) -> rusqlite::Connection {
        if let Some(copy) = self.copy.take() {
            copy.remove_sync();
        }
        self.conn.take().expect("SQLite file used after close")
    }
}

impl Drop for SqliteFile {
    fn drop(&mut self) {
        if let Some(copy) = self.copy.take() {
            drop(self.conn.take());
            copy.remove_sync();
        }
    }
}

/// `sqliteOpen(ws, name)`: opens a workspace SQLite file (`database.sqlite` when `name` is empty), with
/// `save` and `close`. 400 for a bad name, 404 when the file does not exist (copied access only).
pub async fn sqlite_open_file(app: &AppState, ws: &str, name: &str) -> anyhow::Result<SqliteFile> {
    need(app, ws, EngineId::Sqlite)?;
    let name = if name.is_empty() { "database.sqlite" } else { name };
    if !SQLITE_NAME.is_match(name) {
        return fail("SQLite files must end in .sqlite, .sqlite3 or .db.", 400);
    }
    let rel = format!("{SQLITE_DIR}/{name}");
    let files = app.db.files();
    if let Some(local) = files.local_path(ws, &rel) {
        let conn = rusqlite::Connection::open(local)?;
        conn.busy_timeout(Duration::from_millis(5000))?;
        return Ok(SqliteFile { conn: Some(conn), copy: None });
    }
    let Some(data) = files.read(ws, &rel).await? else { return fail(format!("{rel} does not exist."), 404) };
    let dir = std::env::temp_dir().join("rv-sqlite").join(ws);
    tokio::fs::create_dir_all(&dir).await?;
    let path = dir.join(format!("{}-{}-{name}", crate::config::now_ms(), crate::util::random_id("abcdefghijklmnopqrstuvwxyz0123456789", 11)));
    tokio::fs::write(&path, data).await?;
    let copy = Copy { path: path.clone(), rel, ws: ws.to_string(), files };
    match rusqlite::Connection::open(&path) {
        Ok(conn) => Ok(SqliteFile { conn: Some(conn), copy: Some(copy) }),
        Err(e) => {
            copy.remove_sync();
            Err(e.into())
        }
    }
}

/// Opens a SQLite file of the workspace (`database.sqlite` when `name` is empty). In place when the file
/// access has a local path; otherwise on a copy that is read-only (see [`SqliteFile::into_connection`]):
/// use [`sqlite_open_file`] to write through a copy.
pub async fn sqlite_open(app: &AppState, ws: &str, name: &str) -> anyhow::Result<rusqlite::Connection> {
    Ok(sqlite_open_file(app, ws, name).await?.into_connection())
}

// ---- MongoDB and Redis keep a small client per workspace, closed when idle ----

/// How a cached client is closed.
trait Close: Send + 'static {
    fn close(self) -> BoxFuture<'static, ()>;
}

impl Close for mongodb::Client {
    fn close(self) -> BoxFuture<'static, ()> {
        Box::pin(async move { self.shutdown().await })
    }
}

impl Close for redis::aio::MultiplexedConnection {
    fn close(self) -> BoxFuture<'static, ()> {
        // Dropping the last handle closes the connection.
        Box::pin(async move { drop(self) })
    }
}

type Pick<K, T> = fn(&Clients) -> &Mutex<HashMap<K, Cached<T>>>;

/// `cached(key, make)`: the client under `key` (its idle timer restarted), or a new one from `make`.
async fn cached<K, T, Fut>(app: &AppState, pick: Pick<K, T>, key: K, make: impl FnOnce() -> Fut) -> anyhow::Result<T>
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    T: Clone + Close,
    Fut: std::future::Future<Output = anyhow::Result<T>>,
{
    if let Some(hit) = lock(pick(&app.db.clients)).get_mut(&key) {
        hit.used = Instant::now();
        return Ok(hit.client.clone());
    }
    let made = make().await?;
    let clients = &app.db.clients;
    let id = clients.next.fetch_add(1, Ordering::Relaxed);
    let raced = {
        let mut map = lock(pick(clients));
        match map.get_mut(&key) {
            // Made at the same moment by another request: keep that one.
            Some(other) => {
                other.used = Instant::now();
                Some(other.client.clone())
            }
            None => {
                map.insert(key.clone(), Cached { client: made.clone(), used: Instant::now(), id });
                None
            }
        }
    };
    match raced {
        Some(client) => {
            made.close().await;
            Ok(client)
        }
        None => {
            reap_when_idle(app.downgrade(), pick, key, id);
            Ok(made)
        }
    }
}

/// Closes the client under `key` once it has been idle for [`IDLE`] (unless it was replaced or closed).
fn reap_when_idle<K, T>(weak: WeakAppState, pick: Pick<K, T>, key: K, id: u64)
where
    K: Eq + Hash + Clone + Send + Sync + 'static,
    T: Close,
{
    tokio::spawn(async move {
        let mut wait = IDLE;
        loop {
            tokio::time::sleep(wait).await;
            let Some(app) = weak.upgrade() else { return };
            let gone = {
                let mut map = lock(pick(&app.db.clients));
                match map.get(&key) {
                    Some(c) if c.id == id => {
                        let idle = c.used.elapsed();
                        if idle >= IDLE {
                            map.remove(&key).map(|c| c.client)
                        } else {
                            wait = IDLE - idle;
                            None
                        }
                    }
                    _ => return,
                }
            };
            if let Some(client) = gone {
                client.close().await;
                return;
            }
        }
    });
}

pub async fn mongo_client(app: &AppState, ws: &str) -> anyhow::Result<mongodb::Client> {
    let r = need(app, ws, EngineId::Mongo)?;
    reachable(app, ws, EngineId::Mongo).await?;
    cached(app, |c| &c.mongo, ws.to_string(), || async move {
        let uri = format!("mongodb://app:{}@{}:27017/?authSource=admin", r.password, container_name(ws, EngineId::Mongo));
        let mut opts = mongodb::options::ClientOptions::parse(uri).await?;
        opts.server_selection_timeout = Some(CONNECT_TIMEOUT);
        opts.connect_timeout = Some(CONNECT_TIMEOUT);
        opts.max_pool_size = Some(3);
        opts.direct_connection = Some(true);
        let client = mongodb::Client::with_options(opts)?;
        // `client.connect()`: the driver connects lazily, so make it reach the server now.
        if let Err(e) = client.database("admin").run_command(mongodb::bson::doc! { "ping": 1 }).await {
            client.shutdown().await;
            return Err(e.into());
        }
        Ok(client)
    })
    .await
}

pub async fn redis_client(app: &AppState, ws: &str, db: i64) -> anyhow::Result<redis::aio::MultiplexedConnection> {
    let r = need(app, ws, EngineId::Redis)?;
    reachable(app, ws, EngineId::Redis).await?;
    if !(0..=15).contains(&db) {
        return fail("Redis databases are numbered 0 to 15.", 400);
    }
    cached(app, |c| &c.redis, (ws.to_string(), db), || async move {
        use redis::IntoConnectionInfo;
        let info = (container_name(ws, EngineId::Redis), 6379u16)
            .into_connection_info()?
            .set_redis_settings(redis::RedisConnectionInfo::default().set_password(&r.password).set_db(db));
        let client = redis::Client::open(info)?;
        let cfg = redis::AsyncConnectionConfig::new().set_connection_timeout(Some(CONNECT_TIMEOUT));
        Ok(client.get_multiplexed_async_connection_with_config(&cfg).await?)
    })
    .await
}

/// Closes the clients of a workspace (one engine, or all). Only MongoDB and Redis keep clients.
pub async fn close_clients(app: &AppState, ws: &str, engine: Option<EngineId>) {
    let clients = &app.db.clients;
    let mongo: Vec<mongodb::Client> = if engine.is_none() || engine == Some(EngineId::Mongo) {
        lock(&clients.mongo).remove(ws).map(|c| c.client).into_iter().collect()
    } else {
        Vec::new()
    };
    let redis: Vec<redis::aio::MultiplexedConnection> = if engine.is_none() || engine == Some(EngineId::Redis) {
        let mut map = lock(&clients.redis);
        let keys: Vec<(String, i64)> = map.keys().filter(|(w, _)| w == ws).cloned().collect();
        keys.into_iter().filter_map(|k| map.remove(&k)).map(|c| c.client).collect()
    } else {
        Vec::new()
    };
    for c in mongo {
        c.close().await;
    }
    for c in redis {
        c.close().await;
    }
}

/// Is the engine answering? Used for the status dot (SQLite always is).
pub async fn ping(app: &AppState, ws: &str, engine: EngineId) -> bool {
    let res: anyhow::Result<()> = async {
        match engine {
            EngineId::Mariadb => drop(mysql_connection(app, ws, None, false, None).await?),
            EngineId::Postgres => drop(pg_client(app, ws, "app", None).await?),
            EngineId::Mongo => {
                mongo_client(app, ws).await?.database("admin").run_command(mongodb::bson::doc! { "ping": 1 }).await?;
            }
            EngineId::Redis => {
                let mut c = redis_client(app, ws, 0).await?;
                let _: String = redis::cmd("PING").query_async(&mut c).await?;
            }
            EngineId::Sqlite => {}
        }
        Ok(())
    }
    .await;
    if res.is_err() && matches!(engine, EngineId::Mongo | EngineId::Redis) {
        close_clients(app, ws, Some(engine)).await;
    }
    res.is_ok()
}

/// `withTimeout`: gives up after `timeout` with 408 "<what> took longer than N s and was stopped.". (In the
/// TS the work kept going; here the future is dropped, which cancels it.) The TS defaults are
/// [`QUERY_TIMEOUT`] and "The query".
pub async fn with_timeout<T>(fut: impl std::future::Future<Output = anyhow::Result<T>>, timeout: Duration, what: &str) -> anyhow::Result<T> {
    match tokio::time::timeout(timeout, fut).await {
        Ok(r) => r,
        Err(_) => {
            let s = crate::config::js_fmt(js_round(timeout.as_millis() as f64 / 1000.0));
            Err(DbError::new(format!("{what} took longer than {s} s and was stopped."), 408).into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn timeouts() {
        let slow = async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Ok(1)
        };
        let e = with_timeout(slow, Duration::from_millis(20), "The query").await.unwrap_err();
        assert_eq!(e.downcast_ref::<DbError>().unwrap(), &DbError::new("The query took longer than 0 s and was stopped.", 408));
        let e = with_timeout(std::future::pending::<anyhow::Result<()>>(), Duration::from_millis(1500), "The command").await.unwrap_err();
        assert_eq!(e.to_string(), "The command took longer than 2 s and was stopped.");
        assert_eq!(with_timeout(async { Ok(3) }, Duration::from_secs(1), "x").await.unwrap(), 3);
    }

    /// Sessions hold a `SqliteFile` behind `Send` futures.
    #[allow(dead_code)]
    fn sqlite_file_futures_are_send(f: &mut SqliteFile) {
        fn send<T: Send>(_: T) {}
        send(f.save());
        send(f.close());
    }

    #[test]
    fn sqlite_names() {
        for ok in ["database.sqlite", "app.db", "x_1.sqlite3", "a.b.db"] {
            assert!(SQLITE_NAME.is_match(ok), "{ok}");
        }
        for bad in [".hidden.db", "x.txt", "../x.db", "a/b.db", "x.sqlite.bak"] {
            assert!(!SQLITE_NAME.is_match(bad), "{bad}");
        }
    }
}
