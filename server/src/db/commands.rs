//! Ready-made commands of the Databases panel per engine (port of `api/src/db/commands.ts`). Each lists
//! what it runs, so the panel can show it first.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value, json};

use super::engines::EngineId;
use super::errors::fail;

#[derive(Debug, Clone, Serialize)]
pub struct Param {
    pub name: &'static str,
    pub label: &'static str,
    /// 'name' | 'password' | 'table' | 'text'.
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<&'static str>,
}

/// The params of a command, by name.
pub type Params = HashMap<String, String>;
type Run = fn(&Params, &str) -> anyhow::Result<Vec<String>>;

/// One command (its statements are built from the params by `run`).
#[derive(Debug, Clone)]
pub struct CommandDef {
    pub id: &'static str,
    /// 'Inspect' | 'Manage' | 'Danger'.
    pub group: &'static str,
    pub danger: bool,
    pub label: &'static str,
    pub description: &'static str,
    pub params: Vec<Param>,
    /// What runs, with the params filled in (SQL statements, a Mongo command, or Redis command lines).
    run_fn: Run,
}

impl CommandDef {
    /// The statements (SQL, Mongo or Redis lines) for these params, in database `db`.
    pub fn run(&self, params: &Params, db: &str) -> anyhow::Result<Vec<String>> {
        (self.run_fn)(params, db)
    }
}

static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$").expect("regex"));

fn name<'a>(v: Option<&'a String>, what: &str) -> anyhow::Result<&'a str> {
    match v {
        Some(v) if NAME.is_match(v) => Ok(v),
        _ => fail(format!("{what}: use letters, digits and _ (start with a letter)."), 400),
    }
}

fn pw(v: Option<&String>) -> anyhow::Result<&str> {
    match v {
        Some(v) if (6..=100).contains(&v.encode_utf16().count()) && !v.contains(['\'', '"', '\\', '\n']) => Ok(v),
        _ => fail("Password: 6 to 100 characters, no quotes or backslashes.", 400),
    }
}

fn table_name(v: Option<&String>) -> anyhow::Result<&str> {
    match v {
        Some(v) if !v.is_empty() && v.encode_utf16().count() <= 128 && !v.contains(['`', '"', '\\', '\n', ';']) => Ok(v),
        _ => fail("Pick a table.", 400),
    }
}

/// `p.user` interpolated into a template: `undefined` when missing (only reached once `name` passed).
fn raw<'a>(p: &'a Params, k: &str) -> &'a str {
    p.get(k).map_or("undefined", String::as_str)
}

fn fixed(lines: &[&str]) -> anyhow::Result<Vec<String>> {
    Ok(lines.iter().map(|s| s.to_string()).collect())
}

const fn param(name: &'static str, label: &'static str, kind: &'static str, placeholder: Option<&'static str>) -> Param {
    Param { name, label, kind, placeholder }
}

#[allow(clippy::too_many_arguments)]
fn cmd(id: &'static str, group: &'static str, danger: bool, label: &'static str, description: &'static str, params: Vec<Param>, run_fn: Run) -> CommandDef {
    CommandDef { id, group, danger, label, description, params, run_fn }
}

fn table_param() -> Vec<Param> {
    vec![param("table", "Table", "table", None)]
}

fn mariadb() -> Vec<CommandDef> {
    vec![
        cmd("tables", "Inspect", false, "List tables", "Tables and views of this database.", vec![], |_, _| fixed(&["SHOW FULL TABLES"])),
        cmd("sizes", "Inspect", false, "Table sizes", "Rows and disk space per table.", vec![], |_, _| {
            fixed(&["SELECT table_name AS `table`, table_rows AS `rows`, ROUND((data_length + index_length) / 1024 / 1024, 2) AS size_mb FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY data_length + index_length DESC"])
        }),
        cmd("dbsize", "Inspect", false, "Database sizes", "Space used by each database.", vec![], |_, _| {
            fixed(&["SELECT table_schema AS `database`, ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS size_mb FROM information_schema.tables WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys') GROUP BY table_schema"])
        }),
        cmd("processlist", "Inspect", false, "Show processlist", "Connections and the queries they run.", vec![], |_, _| fixed(&["SHOW FULL PROCESSLIST"])),
        cmd("status", "Inspect", false, "Server status", "Version, uptime and connection counters.", vec![], |_, _| {
            fixed(&[
                "SELECT VERSION() AS version, @@max_connections AS max_connections, @@innodb_buffer_pool_size / 1024 / 1024 AS buffer_pool_mb",
                "SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime','Threads_connected','Questions','Slow_queries','Bytes_received','Bytes_sent')",
            ])
        }),
        cmd("users", "Inspect", false, "List users", "Accounts that can sign in.", vec![], |_, _| fixed(&["SELECT user, host FROM mysql.user ORDER BY user"])),
        cmd("create-db", "Manage", false, "Create database", "A new empty database.", vec![param("name", "Database name", "name", Some("shop"))], |p, _| {
            Ok(vec![format!("CREATE DATABASE `{}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci", name(p.get("name"), "Database name")?)])
        }),
        cmd(
            "create-user",
            "Manage",
            false,
            "Create user",
            "A user with all rights on one database.",
            vec![param("user", "User name", "name", Some("shop_user")), param("password", "Password", "password", None), param("database", "Database", "name", Some("app"))],
            |p, _| {
                let user = name(p.get("user"), "User name")?;
                let first = format!("CREATE USER '{user}'@'%' IDENTIFIED BY '{}'", pw(p.get("password"))?);
                Ok(vec![first, format!("GRANT ALL PRIVILEGES ON `{}`.* TO '{}'@'%'", name(p.get("database"), "Database")?, raw(p, "user")), "FLUSH PRIVILEGES".into()])
            },
        ),
        cmd("optimize", "Manage", false, "Optimize table", "Rebuilds a table to reclaim space.", table_param(), |p, _| {
            Ok(vec![format!("OPTIMIZE TABLE `{}`", table_name(p.get("table"))?)])
        }),
        cmd("truncate", "Danger", true, "Truncate table", "Deletes every row of a table.", table_param(), |p, _| {
            Ok(vec!["SET FOREIGN_KEY_CHECKS = 0".into(), format!("TRUNCATE TABLE `{}`", table_name(p.get("table"))?), "SET FOREIGN_KEY_CHECKS = 1".into()])
        }),
        cmd("reset", "Danger", true, "Reset database", "Drops every table and view of this database.", vec![], |_, db| {
            let d = name(Some(&db.to_string()), "Database")?.to_string();
            Ok(vec![format!("DROP DATABASE `{d}`"), format!("CREATE DATABASE `{db}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci")])
        }),
    ]
}

fn postgres() -> Vec<CommandDef> {
    vec![
        cmd("tables", "Inspect", false, "List tables", "Tables and views outside the system schemas.", vec![], |_, _| {
            fixed(&["SELECT table_schema AS schema, table_name AS name, table_type AS type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1, 2"])
        }),
        cmd("sizes", "Inspect", false, "Table sizes", "Estimated rows and disk space per table.", vec![], |_, _| {
            fixed(&["SELECT relname AS table, n_live_tup AS rows, pg_size_pretty(pg_total_relation_size(relid)) AS size FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC"])
        }),
        cmd("dbsize", "Inspect", false, "Database sizes", "Space used by each database.", vec![], |_, _| {
            fixed(&["SELECT datname AS database, pg_size_pretty(pg_database_size(datname)) AS size FROM pg_database WHERE NOT datistemplate ORDER BY pg_database_size(datname) DESC"])
        }),
        cmd("processlist", "Inspect", false, "Show activity", "Connections and what they run (pg_stat_activity).", vec![], |_, _| {
            fixed(&["SELECT pid, usename AS user, datname AS database, state, now() - query_start AS running_for, left(query, 200) AS query FROM pg_stat_activity WHERE backend_type = 'client backend' ORDER BY query_start"])
        }),
        cmd("status", "Inspect", false, "Server status", "Version, uptime and settings.", vec![], |_, _| {
            fixed(&["SELECT version(), now() - pg_postmaster_start_time() AS uptime, current_setting('max_connections') AS max_connections, current_setting('shared_buffers') AS shared_buffers"])
        }),
        cmd("users", "Inspect", false, "List roles", "Roles that can sign in.", vec![], |_, _| {
            fixed(&["SELECT rolname AS role, rolsuper AS superuser, rolcreatedb AS create_db FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1"])
        }),
        cmd("create-db", "Manage", false, "Create database", "A new empty database.", vec![param("name", "Database name", "name", Some("shop"))], |p, _| {
            Ok(vec![format!("CREATE DATABASE \"{}\"", name(p.get("name"), "Database name")?)])
        }),
        cmd(
            "create-user",
            "Manage",
            false,
            "Create user",
            "A role that owns a new database.",
            vec![param("user", "User name", "name", Some("shop_user")), param("password", "Password", "password", None), param("database", "Database", "name", Some("shop"))],
            |p, _| {
                let user = name(p.get("user"), "User name")?;
                let first = format!("CREATE ROLE \"{user}\" LOGIN PASSWORD '{}'", pw(p.get("password"))?);
                Ok(vec![first, format!("GRANT ALL PRIVILEGES ON DATABASE \"{}\" TO \"{}\"", name(p.get("database"), "Database")?, raw(p, "user"))])
            },
        ),
        cmd("vacuum", "Manage", false, "Vacuum analyze", "Reclaims space and refreshes planner statistics.", vec![], |_, _| fixed(&["VACUUM ANALYZE"])),
        cmd("truncate", "Danger", true, "Truncate table", "Deletes every row (and restarts its ids).", table_param(), |p, _| {
            let t = table_name(p.get("table"))?.split('.').map(|x| format!("\"{x}\"")).collect::<Vec<_>>().join(".");
            Ok(vec![format!("TRUNCATE TABLE {t} RESTART IDENTITY CASCADE")])
        }),
        cmd("reset", "Danger", true, "Reset database", "Drops the public schema with everything in it, then recreates it.", vec![], |_, _| {
            fixed(&["DROP SCHEMA public CASCADE", "CREATE SCHEMA public", "GRANT ALL ON SCHEMA public TO public"])
        }),
    ]
}

fn sqlite() -> Vec<CommandDef> {
    vec![
        cmd("tables", "Inspect", false, "List tables", "Tables, views, indexes and triggers.", vec![], |_, _| {
            fixed(&["SELECT type, name, tbl_name AS 'table' FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"])
        }),
        cmd("dbsize", "Inspect", false, "Database size", "File size from page count and page size.", vec![], |_, _| {
            fixed(&["SELECT page_count * page_size AS bytes, ROUND(page_count * page_size / 1024.0 / 1024.0, 2) AS mb, page_count, page_size FROM pragma_page_count(), pragma_page_size()"])
        }),
        cmd("integrity", "Inspect", false, "Integrity check", "Looks for corruption.", vec![], |_, _| fixed(&["PRAGMA integrity_check"])),
        cmd("status", "Inspect", false, "SQLite version", "Library version and journal mode.", vec![], |_, _| fixed(&["SELECT sqlite_version() AS version", "PRAGMA journal_mode"])),
        cmd("vacuum", "Manage", false, "Vacuum", "Rebuilds the file to reclaim space.", vec![], |_, _| fixed(&["VACUUM"])),
        cmd("truncate", "Danger", true, "Empty table", "Deletes every row of a table.", table_param(), |p, _| Ok(vec![format!("DELETE FROM \"{}\"", table_name(p.get("table"))?)])),
        cmd("reset", "Danger", true, "Reset database", "Drops every table, view, index and trigger.", vec![], |_, _| fixed(&["__reset__"])),
    ]
}

fn mongo() -> Vec<CommandDef> {
    vec![
        cmd("stats", "Inspect", false, "Database stats", "Collections, objects and sizes (dbStats).", vec![], |_, _| fixed(&[r#"{"dbStats": 1, "scale": 1024}"#])),
        cmd("collections", "Inspect", false, "List collections", "listCollections.", vec![], |_, _| fixed(&[r#"{"listCollections": 1, "nameOnly": true}"#])),
        cmd("status", "Inspect", false, "Server status", "Version, uptime, connections, memory.", vec![], |_, _| {
            fixed(&[r#"{"serverStatus": 1, "repl": 0, "metrics": 0, "locks": 0, "wiredTiger": 0, "tcmalloc": 0}"#])
        }),
        cmd("currentop", "Inspect", false, "Current operations", "What the server is doing now.", vec![], |_, _| fixed(&[r#"{"currentOp": 1, "active": true}"#])),
        cmd("build", "Inspect", false, "Build info", "Version and build details.", vec![], |_, _| fixed(&[r#"{"buildInfo": 1}"#])),
        cmd("create-collection", "Manage", false, "Create collection", "A new empty collection.", vec![param("name", "Collection name", "name", Some("events"))], |p, _| {
            Ok(vec![json!({ "create": name(p.get("name"), "Collection name")? }).to_string()])
        }),
        cmd("drop-collection", "Danger", true, "Drop collection", "Deletes a collection and its documents.", vec![param("table", "Collection", "table", None)], |p, _| {
            Ok(vec![json!({ "drop": table_name(p.get("table"))? }).to_string()])
        }),
        cmd("reset", "Danger", true, "Drop database", "Deletes this database with every collection.", vec![], |_, _| fixed(&[r#"{"dropDatabase": 1}"#])),
    ]
}

fn redis() -> Vec<CommandDef> {
    vec![
        cmd("info", "Inspect", false, "INFO", "Server, clients, memory, keyspace.", vec![], |_, _| fixed(&["INFO"])),
        cmd("memory", "Inspect", false, "Memory", "INFO memory.", vec![], |_, _| fixed(&["INFO memory"])),
        cmd("dbsize", "Inspect", false, "DBSIZE", "Number of keys in this database.", vec![], |_, _| fixed(&["DBSIZE"])),
        cmd("keyspace", "Inspect", false, "Keyspace", "Keys per database.", vec![], |_, _| fixed(&["INFO keyspace"])),
        cmd("clients", "Inspect", false, "CLIENT LIST", "Open connections.", vec![], |_, _| fixed(&["CLIENT LIST"])),
        cmd("slowlog", "Inspect", false, "SLOWLOG", "The 10 slowest recent commands.", vec![], |_, _| fixed(&["SLOWLOG GET 10"])),
        cmd("maxmemory", "Inspect", false, "Memory limit", "CONFIG GET maxmemory*.", vec![], |_, _| fixed(&["CONFIG GET maxmemory*"])),
        cmd("flushdb", "Danger", true, "FLUSHDB", "Deletes every key of this database.", vec![], |_, _| fixed(&["FLUSHDB"])),
        cmd("reset", "Danger", true, "FLUSHALL", "Deletes every key of every database.", vec![], |_, _| fixed(&["FLUSHALL"])),
    ]
}

static MARIADB: LazyLock<Vec<CommandDef>> = LazyLock::new(mariadb);
static POSTGRES: LazyLock<Vec<CommandDef>> = LazyLock::new(postgres);
static SQLITE: LazyLock<Vec<CommandDef>> = LazyLock::new(sqlite);
static MONGO: LazyLock<Vec<CommandDef>> = LazyLock::new(mongo);
static REDIS: LazyLock<Vec<CommandDef>> = LazyLock::new(redis);

pub fn commands(engine: EngineId) -> &'static [CommandDef] {
    match engine {
        EngineId::Mariadb => &MARIADB,
        EngineId::Postgres => &POSTGRES,
        EngineId::Sqlite => &SQLITE,
        EngineId::Mongo => &MONGO,
        EngineId::Redis => &REDIS,
    }
}

/// The command, or 'Unknown command.' (404).
pub fn find(engine: EngineId, id: &str) -> anyhow::Result<&'static CommandDef> {
    match commands(engine).iter().find(|c| c.id == id) {
        Some(c) => Ok(c),
        None => fail("Unknown command.", 404),
    }
}

/// The body of GET …/commands: the list for the panel, with the text each command runs (placeholders left in).
pub fn describe(engine: EngineId) -> Value {
    Value::Array(
        commands(engine)
            .iter()
            .map(|c| {
                let sample: Params = c
                    .params
                    .iter()
                    .map(|p| {
                        let v = match p.kind {
                            "password" => "secret123",
                            "table" => "table",
                            _ if p.name.is_empty() => "x",
                            _ => p.name,
                        };
                        (p.name.to_string(), v.to_string())
                    })
                    .collect();
                let preview: Vec<String> = c.run(&sample, "current").unwrap_or_default().into_iter().filter(|s| s != "__reset__").collect();
                let mut m = Map::new();
                m.insert("id".into(), json!(c.id));
                m.insert("group".into(), json!(c.group));
                if c.danger {
                    m.insert("danger".into(), json!(true));
                }
                m.insert("label".into(), json!(c.label));
                m.insert("description".into(), json!(c.description));
                if !c.params.is_empty() {
                    m.insert("params".into(), json!(c.params));
                }
                m.insert("preview".into(), json!(preview));
                Value::Object(m)
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pairs: &[(&str, &str)]) -> Params {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn describes_with_previews() {
        let list = describe(EngineId::Mariadb);
        let user = list.as_array().unwrap().iter().find(|c| c["id"] == "create-user").unwrap();
        let keys: Vec<&String> = user.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["id", "group", "label", "description", "params", "preview"]);
        assert_eq!(user["preview"][0], "CREATE USER 'user'@'%' IDENTIFIED BY 'secret123'");
        assert_eq!(user["params"][1], json!({"name": "password", "label": "Password", "kind": "password"}));
        let reset = list.as_array().unwrap().iter().find(|c| c["id"] == "reset").unwrap();
        assert_eq!(reset["danger"], true);
        assert_eq!(reset["preview"][0], "DROP DATABASE `current`");
        let sqlite = describe(EngineId::Sqlite);
        assert_eq!(sqlite.as_array().unwrap().last().unwrap()["preview"], json!([]));
        assert_eq!(describe(EngineId::Redis).as_array().unwrap().len(), 9);
    }

    #[test]
    fn checks_params() {
        let c = find(EngineId::Postgres, "truncate").unwrap();
        assert_eq!(c.run(&p(&[("table", "s.t")]), "db").unwrap(), vec!["TRUNCATE TABLE \"s\".\"t\" RESTART IDENTITY CASCADE"]);
        assert_eq!(c.run(&p(&[("table", "a;b")]), "db").unwrap_err().to_string(), "Pick a table.");
        let u = find(EngineId::Mariadb, "create-user").unwrap();
        assert_eq!(u.run(&p(&[("user", "1x")]), "db").unwrap_err().to_string(), "User name: use letters, digits and _ (start with a letter).");
        assert_eq!(u.run(&p(&[("user", "x"), ("password", "abc")]), "db").unwrap_err().to_string(), "Password: 6 to 100 characters, no quotes or backslashes.");
        let m = find(EngineId::Mongo, "drop-collection").unwrap();
        assert_eq!(m.run(&p(&[("table", "ev\"x")]), "db").unwrap_err().to_string(), "Pick a table.");
        assert_eq!(m.run(&p(&[("table", "évents")]), "db").unwrap(), vec![r#"{"drop":"évents"}"#]);
        let e = find(EngineId::Redis, "nope").unwrap_err();
        assert_eq!(e.downcast_ref::<super::super::errors::DbError>().unwrap().status, 404);
    }
}
