//! The database engines a workspace can have, and how each sidecar is set up (port of `api/src/db/engines.ts`).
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
    /// `DEFS[engine].env(r)`: the container's environment.
    pub fn env(&self, r: &DbRecord) -> Vec<String> {
        match self.id {
            EngineId::Mariadb => vec![
                format!("MARIADB_ROOT_PASSWORD={}", r.root_password),
                "MARIADB_DATABASE=app".into(),
                "MARIADB_USER=app".into(),
                format!("MARIADB_PASSWORD={}", r.password),
            ],
            EngineId::Postgres => vec![
                format!("POSTGRES_PASSWORD={}", r.password),
                "POSTGRES_USER=app".into(),
                "POSTGRES_DB=app".into(),
                "PGDATA=/var/lib/postgresql/data/pgdata".into(),
            ],
            EngineId::Mongo => vec![
                "MONGO_INITDB_ROOT_USERNAME=app".into(),
                format!("MONGO_INITDB_ROOT_PASSWORD={}", r.password),
                "MONGO_INITDB_DATABASE=app".into(),
            ],
            EngineId::Redis | EngineId::Sqlite => vec![],
        }
    }

    /// `DEFS[engine].cmd(r)`: the container's command (every server engine has one).
    pub fn cmd(&self, r: &DbRecord) -> Option<Vec<String>> {
        let list: &[&str] = match self.id {
            EngineId::Mariadb => &[
                "--innodb-buffer-pool-size=32M",
                "--innodb-log-file-size=16M",
                "--performance-schema=OFF",
                "--max-connections=40",
                "--skip-name-resolve",
                "--key-buffer-size=4M",
                "--table-open-cache=200",
                "--character-set-server=utf8mb4",
                "--collation-server=utf8mb4_unicode_ci",
            ],
            EngineId::Postgres => &[
                "postgres", "-c", "shared_buffers=32MB", "-c", "max_connections=30", "-c", "work_mem=2MB", "-c", "maintenance_work_mem=16MB", "-c",
                "effective_cache_size=64MB",
            ],
            // Small journal files (100 MB each by default) and index builds allowed on a small disk. Current
            // 8.0 images refuse log.file_max in the config string unless its allow list is turned off; the
            // string is ours (nothing from the person reaches it), so turning the list off is safe.
            EngineId::Mongo => &[
                "mongod",
                "--wiredTigerCacheSizeGB",
                "0.25",
                "--quiet",
                "--wiredTigerEngineConfigString",
                "log=(file_max=16MB)",
                "--setParameter",
                "wiredTigerDisableSecureConfigStringHandling=true",
                "--setParameter",
                "diagnosticDataCollectionEnabled=false",
                "--setParameter",
                "indexBuildMinAvailableDiskSpaceMB=32",
            ],
            EngineId::Redis => {
                let pw = r.password.as_str();
                return Some(
                    ["redis-server", "--requirepass", pw, "--maxmemory", "96mb", "--maxmemory-policy", "noeviction", "--appendonly", "yes", "--save", "300 10"]
                        .map(String::from)
                        .to_vec(),
                );
            }
            EngineId::Sqlite => return None,
        };
        Some(list.iter().map(|s| s.to_string()).collect())
    }
}

/// `process.env[name] ?? d`.
fn image(var: &str, d: &str) -> String {
    crate::config::env_str(var, d)
}

static DEFS: LazyLock<[EngineDef; 4]> = LazyLock::new(|| {
    [
        EngineDef {
            id: EngineId::Mariadb,
            name: "MariaDB",
            host: "mariadb",
            port: 3306,
            image: image("RV_DB_IMAGE_MARIADB", "mariadb:11.4"),
            data: "/var/lib/mysql",
            memory_mb: LIMITS.memory_mb,
            user: "app",
            database: "app",
        },
        EngineDef {
            id: EngineId::Postgres,
            name: "PostgreSQL",
            host: "postgres",
            port: 5432,
            image: image("RV_DB_IMAGE_POSTGRES", "postgres:17-alpine"),
            data: "/var/lib/postgresql/data",
            memory_mb: LIMITS.memory_mb,
            user: "app",
            database: "app",
        },
        EngineDef {
            id: EngineId::Mongo,
            name: "MongoDB",
            host: "mongo",
            port: 27017,
            image: image("RV_DB_IMAGE_MONGO", "mongo:8.0"),
            data: "/data/db",
            // MongoDB's storage engine wants a little more than the others.
            memory_mb: LIMITS.memory_mb.max(num("RV_DB_MONGO_MEMORY_MB", 320.0)),
            user: "app",
            database: "app",
        },
        EngineDef {
            id: EngineId::Redis,
            name: "Redis",
            host: "redis",
            port: 6379,
            image: image("RV_DB_IMAGE_REDIS", "redis:7.4-alpine"),
            data: "/data",
            memory_mb: LIMITS.memory_mb,
            user: "default",
            database: "0",
        },
    ]
});

/// `DEFS[engine]` for a server engine (None for SQLite).
pub fn def(engine: EngineId) -> Option<&'static EngineDef> {
    DEFS.iter().find(|d| d.id == engine)
}

pub fn container_name(ws: &str, e: EngineId) -> String {
    format!("rvw-{ws}-{}", e.as_str())
}

pub fn network_name(ws: &str) -> String {
    format!("rvw-{ws}")
}

/// What the person's app uses to connect (hostnames on the workspace network).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Connection {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub database: String,
    pub url: String,
}

fn conn_of(r: &DbRecord) -> Connection {
    let Some(d) = def(r.engine) else {
        let path = format!("/workspace/{SQLITE_FILE}");
        return Connection { host: String::new(), port: 0, user: String::new(), password: String::new(), url: format!("file:{path}"), database: path };
    };
    let pw = &r.password;
    let url = match r.engine {
        EngineId::Mariadb => format!("mysql://app:{pw}@mariadb:3306/app"),
        EngineId::Postgres => format!("postgresql://app:{pw}@postgres:5432/app"),
        EngineId::Mongo => format!("mongodb://app:{pw}@mongo:27017/app?authSource=admin"),
        _ => format!("redis://default:{pw}@redis:6379/0"),
    };
    Connection { host: d.host.into(), port: d.port, user: d.user.into(), password: pw.clone(), database: d.database.into(), url }
}

/// Connection details shown in the panel: `{host, port, user, password, database, url}`.
pub fn connection(r: &DbRecord) -> serde_json::Value {
    serde_json::to_value(conn_of(r)).unwrap_or_default()
}

/// Environment variables the app gets for these databases (lines of .env and of .runverse/env.sh).
pub fn env_vars(list: &[DbRecord]) -> Vec<(String, String)> {
    // `Object.fromEntries`: the last record of an engine wins.
    let by = |e: EngineId| list.iter().rev().find(|r| r.engine == e);
    let mut vars: Vec<(String, String)> = Vec::new();
    let mut push = |k: &str, v: String| vars.push((k.to_string(), v));
    // Laravel's DB_* and the generic DATABASE_URL point at the first SQL database: MariaDB, then PostgreSQL, then SQLite.
    if let Some(main) = by(EngineId::Mariadb).or_else(|| by(EngineId::Postgres)).or_else(|| by(EngineId::Sqlite)) {
        let c = conn_of(main);
        if main.engine == EngineId::Sqlite {
            push("DB_CONNECTION", "sqlite".into());
            push("DB_DATABASE", c.database.clone());
            push("DATABASE_URL", format!("sqlite:///{}", c.database));
        } else {
            push("DB_CONNECTION", if main.engine == EngineId::Mariadb { "mysql" } else { "pgsql" }.into());
            push("DB_HOST", c.host);
            push("DB_PORT", c.port.to_string());
            push("DB_DATABASE", c.database);
            push("DB_USERNAME", c.user);
            push("DB_PASSWORD", c.password);
            push("DATABASE_URL", c.url);
        }
    }
    if let Some(r) = by(EngineId::Mariadb) {
        push("MARIADB_URL", conn_of(r).url);
    }
    if let Some(r) = by(EngineId::Postgres) {
        push("POSTGRES_URL", conn_of(r).url);
    }
    if let Some(r) = by(EngineId::Sqlite) {
        push("SQLITE_PATH", conn_of(r).database);
    }
    if let Some(r) = by(EngineId::Mongo) {
        let c = conn_of(r);
        push("MONGO_URL", c.url.clone());
        push("MONGODB_URI", c.url);
    }
    if let Some(r) = by(EngineId::Redis) {
        let c = conn_of(r);
        push("REDIS_URL", c.url);
        push("REDIS_HOST", "redis".into());
        push("REDIS_PORT", "6379".into());
        push("REDIS_PASSWORD", c.password);
    }
    vars
}

pub const MARK_START: &str = "# >>> runverse databases (managed by the Databases panel)";
pub const MARK_END: &str = "# <<< runverse databases";

/// /workspace/.runverse/env.sh, sourced by the workspace shell.
pub fn env_sh(list: &[DbRecord]) -> String {
    let mut lines = vec![
        "# Written by Runverse: connection settings for this workspace's databases.".to_string(),
        "# Sourced by the workspace shell. Changes here are overwritten.".to_string(),
    ];
    lines.extend(env_vars(list).into_iter().map(|(k, v)| format!("export {k}='{v}'")));
    lines.push(String::new());
    lines.join("\n")
}

/// The managed block for a .env file.
pub fn dotenv_snippet(list: &[DbRecord]) -> String {
    let mut lines = vec![MARK_START.to_string()];
    lines.extend(env_vars(list).into_iter().map(|(k, v)| format!("{k}={v}")));
    lines.push(MARK_END.to_string());
    lines.join("\n")
}

static OLD_BLOCK: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(&format!(r"\n?{}[\s\S]*?{}\n?", regex::escape(MARK_START), regex::escape(MARK_END))).expect("block regex"));
static KEY_LINE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^\s*#?\s*([A-Z][A-Z0-9_]*)\s*=").expect("key regex"));

/// Puts the variables into an existing .env: keys already there (even commented out, like Laravel's
/// "# DB_HOST=127.0.0.1") are replaced in place, so the first definition is the right one; the rest go into
/// a marked block at the end. Removing every engine removes the block.
pub fn merge_dotenv(current: &str, list: &[DbRecord]) -> String {
    let vars = env_vars(list);
    // `new Map(vars)`: the last value of a key wins.
    let value = |k: &str| vars.iter().rev().find(|(key, _)| key == k).map(|(_, v)| v.clone());
    // Drop the old managed block first.
    let text = OLD_BLOCK.replace(current, "\n").into_owned();
    let mut done: Vec<String> = Vec::new();
    let mut text = text
        .split('\n')
        .map(|line| {
            let Some(m) = KEY_LINE.captures(line) else { return line.to_string() };
            let key = &m[1];
            let Some(v) = value(key) else { return line.to_string() };
            if done.iter().any(|d| d == key) {
                return line.to_string();
            }
            done.push(key.to_string());
            format!("{key}={v}")
        })
        .collect::<Vec<_>>()
        .join("\n");
    let rest: Vec<&(String, String)> = vars.iter().filter(|(k, _)| !done.contains(k)).collect();
    text.truncate(text.trim_end_matches('\n').len());
    if !rest.is_empty() {
        let block = rest.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("\n");
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(&format!("{MARK_START}\n{block}\n{MARK_END}"));
    }
    text + "\n"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(engine: EngineId) -> DbRecord {
        DbRecord { ws: "abcd1234".into(), engine, password: "pw".into(), root_password: "root".into(), disk_mb: 512, created_at: 1 }
    }

    #[test]
    fn defs() {
        assert!(def(EngineId::Sqlite).is_none());
        let m = def(EngineId::Mariadb).unwrap();
        assert_eq!(m.env(&rec(EngineId::Mariadb))[0], "MARIADB_ROOT_PASSWORD=root");
        assert_eq!(def(EngineId::Redis).unwrap().cmd(&rec(EngineId::Redis)).unwrap()[2], "pw");
        assert!(def(EngineId::Mongo).unwrap().memory_mb >= 320.0);
        assert_eq!(container_name("abcd1234", EngineId::Redis), "rvw-abcd1234-redis");
    }

    #[test]
    fn connection_json() {
        assert_eq!(
            serde_json::to_string(&connection(&rec(EngineId::Postgres))).unwrap(),
            r#"{"host":"postgres","port":5432,"user":"app","password":"pw","database":"app","url":"postgresql://app:pw@postgres:5432/app"}"#
        );
        assert_eq!(
            serde_json::to_string(&connection(&rec(EngineId::Sqlite))).unwrap(),
            r#"{"host":"","port":0,"user":"","password":"","database":"/workspace/database/database.sqlite","url":"file:/workspace/database/database.sqlite"}"#
        );
    }

    #[test]
    fn env_vars_order() {
        let keys = |l: &[DbRecord]| env_vars(l).into_iter().map(|(k, _)| k).collect::<Vec<_>>();
        assert_eq!(
            keys(&[rec(EngineId::Postgres), rec(EngineId::Redis)]),
            ["DB_CONNECTION", "DB_HOST", "DB_PORT", "DB_DATABASE", "DB_USERNAME", "DB_PASSWORD", "DATABASE_URL", "POSTGRES_URL", "REDIS_URL", "REDIS_HOST", "REDIS_PORT", "REDIS_PASSWORD"]
        );
        let v = env_vars(&[rec(EngineId::Sqlite), rec(EngineId::Mongo)]);
        assert_eq!(v[0], ("DB_CONNECTION".into(), "sqlite".into()));
        assert_eq!(v[2], ("DATABASE_URL".into(), "sqlite:////workspace/database/database.sqlite".into()));
        assert_eq!(v[3].0, "SQLITE_PATH");
        assert_eq!(v[4].0, "MONGO_URL");
        assert!(env_vars(&[]).is_empty());
    }

    #[test]
    fn env_sh_and_snippet() {
        let l = [rec(EngineId::Redis)];
        let sh = env_sh(&l);
        assert!(sh.starts_with("# Written by Runverse"));
        assert!(sh.contains("export REDIS_URL='redis://default:pw@redis:6379/0'\n"));
        assert!(sh.ends_with('\n'));
        assert_eq!(dotenv_snippet(&[]), format!("{MARK_START}\n{MARK_END}"));
    }

    #[test]
    fn merge_replaces_keys_in_place() {
        let current = "APP_NAME=Laravel\n# DB_HOST=127.0.0.1\nDB_HOST=other\nDB_PORT=3306\n\n\n";
        let out = merge_dotenv(current, &[rec(EngineId::Mariadb)]);
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[0], "APP_NAME=Laravel");
        assert_eq!(lines[1], "DB_HOST=mariadb");
        assert_eq!(lines[2], "DB_HOST=other"); // only the first definition is replaced
        assert_eq!(lines[3], "DB_PORT=3306");
        assert_eq!(lines[4], "");
        assert_eq!(lines[5], MARK_START);
        assert_eq!(lines[6], "DB_CONNECTION=mysql");
        assert!(out.ends_with(&format!("MARIADB_URL=mysql://app:pw@mariadb:3306/app\n{MARK_END}\n")));
        // Merging again changes nothing; removing every engine drops the block.
        assert_eq!(merge_dotenv(&out, &[rec(EngineId::Mariadb)]), out);
        assert_eq!(merge_dotenv(&out, &[]), "APP_NAME=Laravel\nDB_HOST=mariadb\nDB_HOST=other\nDB_PORT=3306\n");
        assert_eq!(merge_dotenv("", &[]), "\n");
        assert!(merge_dotenv("", &[rec(EngineId::Redis)]).starts_with(MARK_START));
    }
}
