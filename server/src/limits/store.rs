//! Who created each workspace, bans and abuse flags (port of `api/src/limits/store.ts`), in runverse.db.

use rusqlite::{OptionalExtension, Row, params};
use serde::Serialize;

use super::identity::{Visitor, in_cidr};
use crate::config::now_ms;
use crate::state::AppState;
use crate::store::Store;

/// Creates the group's tables (`ws_owners`, `bans`, `ws_flags`).
pub fn create_tables(store: &Store) -> rusqlite::Result<()> {
    store.with_conn(|c| {
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS ws_owners (
  ws TEXT PRIMARY KEY,
  ip TEXT NOT NULL,
  ip_key TEXT NOT NULL,
  browser TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ws_owners_ip_key ON ws_owners (ip_key);
CREATE INDEX IF NOT EXISTS ws_owners_browser ON ws_owners (browser);
CREATE TABLE IF NOT EXISTS bans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('ip', 'browser')),
  value TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS ws_flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ws TEXT NOT NULL,
  ip_key TEXT,
  browser TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ws_flags_ws ON ws_flags (ws);",
        )
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Owner {
    pub ws: String,
    pub ip: String,
    pub ip_key: String,
    pub browser: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Ban {
    pub id: i64,
    /// 'ip' | 'browser'.
    pub kind: String,
    pub value: String,
    pub reason: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Flag {
    pub id: i64,
    pub ws: String,
    pub ip_key: Option<String>,
    pub browser: Option<String>,
    pub reason: String,
    pub created_at: i64,
}

fn owner(r: &Row<'_>) -> rusqlite::Result<Owner> {
    Ok(Owner { ws: r.get("ws")?, ip: r.get("ip")?, ip_key: r.get("ip_key")?, browser: r.get("browser")?, created_at: r.get("created_at")? })
}

fn ban(r: &Row<'_>) -> rusqlite::Result<Ban> {
    Ok(Ban { id: r.get("id")?, kind: r.get("kind")?, value: r.get("value")?, reason: r.get("reason")?, created_at: r.get("created_at")?, expires_at: r.get("expires_at")? })
}

fn flag(r: &Row<'_>) -> rusqlite::Result<Flag> {
    Ok(Flag { id: r.get("id")?, ws: r.get("ws")?, ip_key: r.get("ip_key")?, browser: r.get("browser")?, reason: r.get("reason")?, created_at: r.get("created_at")? })
}

pub fn record_owner(app: &AppState, ws: &str, v: &Visitor) -> rusqlite::Result<()> {
    app.store.with_conn(|c| {
        c.execute("INSERT OR REPLACE INTO ws_owners (ws, ip, ip_key, browser, created_at) VALUES (?, ?, ?, ?, ?)", params![ws, v.ip, v.key, v.browser, now_ms()])
            .map(|_| ())
    })
}

pub fn owner_of(app: &AppState, ws: &str) -> Option<Owner> {
    app.store.with_conn(|c| c.query_row("SELECT * FROM ws_owners WHERE ws = ?", [ws], owner).optional()).ok().flatten()
}

/// Workspaces this visitor made that still exist.
pub fn owned_count(app: &AppState, v: &Visitor) -> rusqlite::Result<i64> {
    app.store.with_conn(|c| {
        c.query_row(
            "SELECT COUNT(*) AS n FROM ws_owners o JOIN workspaces w ON w.id = o.ws WHERE o.ip_key = ? OR (? IS NOT NULL AND o.browser = ?)",
            params![v.key, v.browser, v.browser],
            |r| r.get(0),
        )
    })
}

/// Forgets owners of deleted workspaces; returns how many.
pub fn forget_deleted(app: &AppState) -> rusqlite::Result<usize> {
    app.store.with_conn(|c| c.execute("DELETE FROM ws_owners WHERE ws NOT IN (SELECT id FROM workspaces)", []))
}

pub fn list_bans(app: &AppState) -> rusqlite::Result<Vec<Ban>> {
    app.store.with_conn(|c| c.prepare("SELECT * FROM bans WHERE expires_at IS NULL OR expires_at > ? ORDER BY id")?.query_map([now_ms()], ban)?.collect())
}

/// The ban that applies to this visitor, if any (an IP, an IPv6 /64, a CIDR range, or the browser id).
pub fn ban_for(app: &AppState, v: &Visitor) -> Option<Ban> {
    list_bans(app).ok()?.into_iter().find(|b| {
        if b.kind == "browser" { v.browser.as_deref() == Some(b.value.as_str()) } else { b.value == v.key || in_cidr(&v.ip, &b.value) }
    })
}

/// `hours`: None or 0 for a ban without end.
pub fn add_ban(app: &AppState, kind: &str, value: &str, reason: &str, hours: Option<f64>) -> rusqlite::Result<()> {
    let now = now_ms();
    let until = hours.filter(|h| *h != 0.0 && !h.is_nan()).map(|h| now + (h * 3_600_000.0) as i64);
    app.store.with_conn(|c| {
        c.execute("INSERT INTO bans (kind, value, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", params![kind, value, reason, now, until]).map(|_| ())
    })
}

/// Removes a ban by id (all digits) or by value; returns how many.
pub fn remove_ban(app: &AppState, id_or_value: &str, kind: &str) -> rusqlite::Result<usize> {
    let id: i64 = if !id_or_value.is_empty() && id_or_value.bytes().all(|b| b.is_ascii_digit()) { id_or_value.parse().unwrap_or(-1) } else { -1 };
    app.store.with_conn(|c| c.execute("DELETE FROM bans WHERE id = ? OR (kind = ? AND value = ?)", params![id, kind, id_or_value]))
}

/// Flags a workspace; returns its owner (who gets the flag counted).
pub fn add_flag(app: &AppState, ws: &str, reason: &str) -> rusqlite::Result<Option<Owner>> {
    let o = owner_of(app, ws);
    app.store.with_conn(|c| {
        c.execute(
            "INSERT INTO ws_flags (ws, ip_key, browser, reason, created_at) VALUES (?, ?, ?, ?, ?)",
            params![ws, o.as_ref().map(|o| &o.ip_key), o.as_ref().and_then(|o| o.browser.as_ref()), reason, now_ms()],
        )
    })?;
    Ok(o)
}

pub fn last_flag_of(app: &AppState, ws: &str) -> Option<Flag> {
    app.store.with_conn(|c| c.query_row("SELECT * FROM ws_flags WHERE ws = ? ORDER BY id DESC LIMIT 1", [ws], flag).optional()).ok().flatten()
}

pub fn flag_count_since(app: &AppState, ip_key: &str, browser: Option<&str>, since: i64) -> rusqlite::Result<i64> {
    app.store.with_conn(|c| {
        c.query_row(
            "SELECT COUNT(*) AS n FROM ws_flags WHERE (ip_key = ? OR (? IS NOT NULL AND browser = ?)) AND created_at > ?",
            params![ip_key, browser, browser, since],
            |r| r.get(0),
        )
    })
}

pub fn list_flags(app: &AppState, limit: i64) -> rusqlite::Result<Vec<Flag>> {
    app.store.with_conn(|c| c.prepare("SELECT * FROM ws_flags ORDER BY id DESC LIMIT ?")?.query_map([limit], flag)?.collect())
}
