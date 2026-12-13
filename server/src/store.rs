//! Share links and project-workspace links in `$DATA_DIR/runverse.db` (port of `api/src/db.ts`).
//! The same SQLite file holds the other groups' tables (workspaces, limits, fuel ledger): they reach the
//! connection through [`Store::with_conn`].

use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::Context as _;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::now_ms;
use crate::util;

/// One file of a run, a share link or a terminal command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodeFile {
    pub name: String,
    pub content: String,
}

/// What a share link stores (`Snippet` in db.ts).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Snippet {
    pub language: String,
    pub files: Vec<CodeFile>,
    #[serde(default)]
    pub folders: Vec<String>,
    #[serde(default)]
    pub stdin: String,
}

/// `kind` column: `snippet` (files stored here) or `workspace` (a project workspace, files on disk).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkKind {
    Snippet,
    Workspace,
}

impl LinkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            LinkKind::Snippet => "snippet",
            LinkKind::Workspace => "workspace",
        }
    }
}

/// A live link as GET /api/snippets/:id answers it (key order as in db.ts's `getSnippet`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSnippet {
    pub kind: String,
    pub language: String,
    /// Stored JSON, passed through as it was saved.
    pub files: Value,
    pub folders: Value,
    pub stdin: String,
    pub expires_at: i64,
}

/// Result of [`Store::save`] (the 201 body of POST /api/snippets).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub id: String,
    pub expires_at: i64,
    pub delete_token: String,
}

const ID_ALPHABET: &str = "23456789abcdefghjkmnpqrstuvwxyz";
const DAY_MS: i64 = 86_400_000;

/// The `runverse.db` connection. Cheap to clone; every call takes the lock for one short statement.
#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
}

impl Store {
    /// Opens (creating) `<data_dir>/runverse.db` and migrates the snippets table like db.ts.
    pub fn open(data_dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(data_dir).with_context(|| format!("creating {}", data_dir.display()))?;
        let conn = Connection::open(data_dir.join("runverse.db")).context("opening runverse.db")?;
        Self::from_connection(conn)
    }

    /// An in-memory store (tests).
    pub fn in_memory() -> anyhow::Result<Self> {
        Self::from_connection(Connection::open_in_memory()?)
    }

    fn from_connection(conn: Connection) -> anyhow::Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS snippets (
  id TEXT PRIMARY KEY,
  language TEXT NOT NULL,
  files TEXT NOT NULL,
  stdin TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
)",
        )?;
        let columns: Vec<String> = {
            let mut st = conn.prepare("PRAGMA table_info(snippets)")?;
            st.query_map([], |r| r.get::<_, String>(1))?.collect::<Result<_, _>>()?
        };
        let has = |c: &str| columns.iter().any(|x| x == c);
        if !has("folders") {
            conn.execute_batch("ALTER TABLE snippets ADD COLUMN folders TEXT NOT NULL DEFAULT '[]'")?;
        }
        if !has("expires_at") {
            conn.execute_batch("ALTER TABLE snippets ADD COLUMN expires_at INTEGER")?;
            conn.execute("UPDATE snippets SET expires_at = ? WHERE expires_at IS NULL", [now_ms() + 30 * DAY_MS])?;
        }
        if !has("delete_token") {
            conn.execute_batch("ALTER TABLE snippets ADD COLUMN delete_token TEXT")?;
        }
        if !has("kind") {
            conn.execute_batch("ALTER TABLE snippets ADD COLUMN kind TEXT NOT NULL DEFAULT 'snippet'")?;
        }
        conn.execute_batch("CREATE INDEX IF NOT EXISTS snippets_expires_at ON snippets (expires_at)")?;
        Ok(Store { conn: Arc::new(Mutex::new(conn)) })
    }

    /// Runs `f` with the connection locked (other groups' tables and queries).
    pub fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        f(&conn)
    }

    /// `saveSnippet`: a new link living `ttl_ms`.
    pub fn save(&self, s: &Snippet, ttl_ms: i64, kind: LinkKind) -> anyhow::Result<Saved> {
        let id = util::random_id(ID_ALPHABET, 8);
        let now = now_ms();
        let delete_token = util::random_base64url(18);
        self.with_conn(|c| {
            c.execute(
                "INSERT INTO snippets (id, language, files, folders, stdin, created_at, expires_at, delete_token, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    s.language,
                    serde_json::to_string(&s.files).unwrap_or_else(|_| "[]".into()),
                    serde_json::to_string(&s.folders).unwrap_or_else(|_| "[]".into()),
                    s.stdin,
                    now,
                    now + ttl_ms,
                    delete_token,
                    kind.as_str()
                ],
            )
        })?;
        Ok(Saved { id, expires_at: now + ttl_ms, delete_token })
    }

    /// `getSnippet`: a link that has not expired.
    pub fn get(&self, id: &str) -> anyhow::Result<Option<StoredSnippet>> {
        let row = self.with_conn(|c| {
            c.query_row(
                "SELECT language, files, folders, stdin, expires_at, kind FROM snippets WHERE id = ? AND expires_at > ?",
                params![id, now_ms()],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                },
            )
            .optional()
        })?;
        let Some((language, files, folders, stdin, expires_at, kind)) = row else { return Ok(None) };
        Ok(Some(StoredSnippet {
            kind,
            language,
            files: serde_json::from_str(&files).context("snippet files")?,
            folders: serde_json::from_str(&folders).context("snippet folders")?,
            stdin,
            expires_at,
        }))
    }

    /// `purgeExpired`: deletes expired share links (not workspaces: the workspace reaper owns those). Returns the count.
    pub fn purge_expired(&self) -> anyhow::Result<usize> {
        Ok(self.with_conn(|c| c.execute("DELETE FROM snippets WHERE expires_at <= ? AND kind != 'workspace'", [now_ms()]))?)
    }

    /// `checkToken`: the link's delete token (the owner's key for a workspace), compared in constant time.
    pub fn check_token(&self, id: &str, token: Option<&str>) -> bool {
        let Some(token) = token.filter(|t| !t.is_empty()) else { return false };
        let stored = self
            .with_conn(|c| {
                c.query_row("SELECT delete_token FROM snippets WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional()
            })
            .ok()
            .flatten()
            .flatten();
        match stored {
            Some(s) if !s.is_empty() => util::timing_safe_eq(s.as_bytes(), token.as_bytes()),
            _ => false,
        }
    }

    /// `deleteSnippet`: deletes the link when the token matches. False if not found or wrong token.
    pub fn delete(&self, id: &str, token: &str) -> anyhow::Result<bool> {
        if !self.check_token(id, Some(token)) {
            return Ok(false);
        }
        Ok(self.with_conn(|c| c.execute("DELETE FROM snippets WHERE id = ?", [id]))? > 0)
    }

    /// `setLinkExpiry`: moves a live link's expiry (extending a workspace). False if the link is gone.
    pub fn set_link_expiry(&self, id: &str, expires_at: i64) -> anyhow::Result<bool> {
        Ok(self.with_conn(|c| c.execute("UPDATE snippets SET expires_at = ? WHERE id = ? AND expires_at > ?", params![expires_at, id, now_ms()]))? > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snippet() -> Snippet {
        Snippet {
            language: "python".into(),
            files: vec![CodeFile { name: "main.py".into(), content: "print(1)".into() }],
            folders: vec!["lib".into()],
            stdin: "in".into(),
        }
    }

    #[test]
    fn save_get_delete() {
        let s = Store::in_memory().unwrap();
        let saved = s.save(&snippet(), 3_600_000, LinkKind::Snippet).unwrap();
        assert_eq!(saved.id.len(), 8);
        assert!(saved.id.chars().all(|c| ID_ALPHABET.contains(c)));
        let got = s.get(&saved.id).unwrap().unwrap();
        assert_eq!(got.kind, "snippet");
        assert_eq!(got.files, serde_json::json!([{ "name": "main.py", "content": "print(1)" }]));
        assert_eq!(got.folders, serde_json::json!(["lib"]));
        assert_eq!(got.expires_at, saved.expires_at);
        let body = serde_json::to_value(&got).unwrap();
        assert!(body.get("expiresAt").is_some());
        assert!(!s.check_token(&saved.id, None));
        assert!(!s.delete(&saved.id, "wrong").unwrap());
        assert!(s.delete(&saved.id, &saved.delete_token).unwrap());
        assert!(s.get(&saved.id).unwrap().is_none());
    }

    #[test]
    fn expiry_and_purge() {
        let s = Store::in_memory().unwrap();
        let gone = s.save(&snippet(), -1, LinkKind::Snippet).unwrap();
        let ws = s.save(&snippet(), -1, LinkKind::Workspace).unwrap();
        let live = s.save(&snippet(), 60_000, LinkKind::Snippet).unwrap();
        assert!(s.get(&gone.id).unwrap().is_none(), "expired links cannot be opened");
        assert!(s.get(&live.id).unwrap().is_some());
        assert_eq!(s.purge_expired().unwrap(), 1, "expired workspaces are left to the reaper");
        assert!(s.check_token(&ws.id, Some(&ws.delete_token)));
        assert!(!s.set_link_expiry(&gone.id, now_ms() + 1000).unwrap());
        assert!(s.set_link_expiry(&live.id, now_ms() + 99_000).unwrap());
    }

    #[test]
    fn migrates_old_tables() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE snippets (id TEXT PRIMARY KEY, language TEXT NOT NULL, files TEXT NOT NULL, stdin TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
             INSERT INTO snippets VALUES ('abcdefgh', 'c', '[]', '', 1);",
        )
        .unwrap();
        let s = Store::from_connection(conn).unwrap();
        let got = s.get("abcdefgh").unwrap().unwrap();
        assert_eq!(got.folders, serde_json::json!([]));
        assert!(got.expires_at > now_ms() + 29 * DAY_MS);
        assert!(!s.check_token("abcdefgh", Some("x")), "old links have no token");
    }
}
