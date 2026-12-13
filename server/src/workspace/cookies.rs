//! Cookies of project previews (port of `api/src/workspace/cookies.ts`): which cookie names a preview set,
//! so only those are passed back to it, and the parent-domain cookies that must never reach a preview.
//!
//! Names are kept as the dev server sets them, so page JavaScript finds them (Laravel's XSRF-TOKEN, read by
//! axios), but every cookie is host-only: its Domain is dropped, so a preview can't set a cookie for the
//! parent domain or for another preview. On the way in, a cookie is passed on if this preview set that name
//! itself, or if its name is not one of the parent-domain cookies. KmerHosting's own cookies are never passed
//! on, not even when the preview set that name.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};

use regex::Regex;

use crate::config::now_ms;
use crate::state::AppState;

/// Cookies of the parent domain (Cloudflare, analytics, …) that a preview never sees.
pub const PARENT_DOMAIN_COOKIES: &[&str] = &[
    "kh_locale", "kh_ref", "kh_ref_sub", "kmerhosting_auth_hint", "CookieConsent", "forum_session", "_gid",
    "sb-*", "__cf*", "cf_*", "_ga*", "dash*",
];
pub const KMERHOSTING_COOKIES: &[&str] = &["kh_*", "kmerhosting_*"];
/// Most cookie names remembered per preview (workspace and port).
pub const MAX_NAMES: usize = 200;

/// `__Host-` / `__Secure-` prefixes (any case).
static SPECIAL: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)^(__Host-|__Secure-)").unwrap());

/// Exact names, or a prefix when the entry ends with "*" (case-insensitive, special prefixes ignored).
fn matches(list: &[&str], name: &str) -> bool {
    let n = SPECIAL.replace(name, "").to_lowercase();
    list.iter().any(|e| match e.strip_suffix('*') {
        Some(prefix) => n.starts_with(&prefix.to_lowercase()),
        None => n == e.to_lowercase(),
    })
}

pub fn is_kmerhosting_cookie(name: &str) -> bool {
    matches(KMERHOSTING_COOKIES, name)
}

pub fn is_parent_domain_cookie(name: &str) -> bool {
    is_kmerhosting_cookie(name) || matches(PARENT_DOMAIN_COOKIES, name)
}

/// Names in memory too (oldest first), so a request doesn't read the database. Keyed by `<ws>:<port>`.
#[derive(Default)]
pub struct CookieCache(Mutex<HashMap<String, Vec<String>>>);

fn key(ws: &str, port: u16) -> String {
    format!("{ws}:{port}")
}

/// Runs `f` on the cached names of a preview, loading them first.
fn with_names<T>(app: &AppState, ws: &str, port: u16, f: impl FnOnce(&mut Vec<String>) -> T) -> T {
    let mut cache = app.workspace.cookies.0.lock().unwrap_or_else(|e| e.into_inner());
    let names = cache.entry(key(ws, port)).or_insert_with(|| {
        app.store
            .with_conn(|c| {
                let mut st = c.prepare("SELECT name FROM preview_cookies WHERE ws = ? AND port = ? ORDER BY seen_at")?;
                st.query_map(rusqlite::params![ws, port], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()
            })
            .unwrap_or_default()
    });
    f(names)
}

/// Cookie names the preview of `ws` on `port` has set.
pub fn known_names(app: &AppState, ws: &str, port: u16) -> HashSet<String> {
    with_names(app, ws, port, |names| names.iter().cloned().collect())
}

/// The dev server set these cookies: remember their names.
pub fn remember_names(app: &AppState, ws: &str, port: u16, names: &[String]) {
    if names.is_empty() {
        return;
    }
    let now = now_ms();
    let trim = with_names(app, ws, port, |known| {
        let mut added = false;
        for n in names {
            match known.iter().position(|k| k == n) {
                Some(i) => {
                    let k = known.remove(i);
                    known.push(k);
                }
                None => {
                    known.push(n.clone());
                    added = true;
                }
            }
            let _ = app.store.with_conn(|c| {
                c.execute(
                    "INSERT INTO preview_cookies (ws, port, name, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (ws, port, name) DO UPDATE SET seen_at = excluded.seen_at",
                    rusqlite::params![ws, port, n, now],
                )
            });
        }
        if added && known.len() > MAX_NAMES {
            let extra = known.len() - MAX_NAMES;
            known.drain(..extra);
            true
        } else {
            false
        }
    });
    if trim {
        let _ = app.store.with_conn(|c| {
            c.execute(
                &format!(
                    "DELETE FROM preview_cookies WHERE ws = ? AND port = ? AND name NOT IN
  (SELECT name FROM preview_cookies WHERE ws = ? AND port = ? ORDER BY seen_at DESC LIMIT {MAX_NAMES})"
                ),
                rusqlite::params![ws, port, ws, port],
            )
        });
    }
}

/// Forgets a workspace's names; returns how many were removed.
pub fn forget_names(app: &AppState, ws: &str) -> usize {
    let prefix = format!("{ws}:");
    app.workspace.cookies.0.lock().unwrap_or_else(|e| e.into_inner()).retain(|k, _| !k.starts_with(&prefix));
    app.store.with_conn(|c| c.execute("DELETE FROM preview_cookies WHERE ws = ?", [ws])).unwrap_or(0)
}

/// Forgets names of workspaces that no longer exist; returns how many were removed.
pub fn forget_orphan_names(app: &AppState) -> usize {
    app.workspace.cookies.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    app.store.with_conn(|c| c.execute("DELETE FROM preview_cookies WHERE ws NOT IN (SELECT id FROM workspaces)", [])).unwrap_or(0)
}

// TEMPORARY (1.1.1 only in the TS, still there): until 1.1.0 previews renamed every cookie to rvp_<name>.
// Browsers still hold those, so rvp_<name> (and __Host-rvp_<name>) is passed on as <name>, unless the
// browser also sent <name> itself (a newer cookie, set since that release).
const LEGACY_PREFIX: &str = "rvp_";

/// The Cookie header to send to the preview: only the names it set itself. None: no Cookie header.
/// `headers`: the visitor's Cookie header lines (joined with "; " as Node does).
pub fn inbound_cookies(headers: &[&str], known: &HashSet<String>) -> Option<String> {
    let raw = headers.join("; ");
    if raw.is_empty() {
        return None;
    }
    let mut plain: Vec<(String, String)> = vec![];
    let mut legacy: Vec<(String, String)> = vec![];
    for part in raw.split(';') {
        let pair = part.trim();
        let Some(eq) = pair.find('=').filter(|eq| *eq >= 1) else { continue };
        let name = pair[..eq].trim();
        let value = &pair[eq + 1..];
        let special = SPECIAL.captures(name).map(|m| m[1].len()).unwrap_or(0);
        if let Some(rest) = name[special..].strip_prefix(LEGACY_PREFIX) {
            legacy.push((format!("{}{rest}", &name[..special]), value.to_string()));
            continue;
        }
        if is_kmerhosting_cookie(name) {
            continue;
        }
        if known.contains(name) || !is_parent_domain_cookie(name) {
            plain.push((name.to_string(), value.to_string()));
        }
    }
    let mut have: HashSet<String> = plain.iter().map(|(n, _)| n.clone()).collect();
    for (n, v) in legacy {
        if !n.is_empty() && !have.contains(&n) && !is_kmerhosting_cookie(&n) {
            have.insert(n.clone());
            plain.push((n, v));
        }
    }
    if plain.is_empty() {
        return None;
    }
    Some(plain.iter().map(|(n, v)| format!("{n}={v}")).collect::<Vec<_>>().join("; "))
}

/// A Set-Cookie line from the preview, rewritten for the preview's own host name, and its cookie name:
/// `(header, name)`. None: the cookie is dropped.
pub fn outbound_cookie(line: &str) -> Option<(String, String)> {
    static DOMAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^\s*domain\s*=").unwrap());
    let mut parts = line.split(';');
    let pair = parts.next().unwrap_or("");
    let attrs: Vec<&str> = parts.collect();
    let eq = pair.find('=').filter(|eq| *eq >= 1)?;
    let name = pair[..eq].trim();
    // KmerHosting's names are never set by a preview.
    if name.is_empty() || is_kmerhosting_cookie(name) {
        return None;
    }
    let has_domain = attrs.iter().any(|a| DOMAIN.is_match(a));
    // A __Host-/__Secure- cookie aimed at another domain: refuse it.
    if SPECIAL.is_match(name) && has_domain {
        return None;
    }
    let mut out = vec![format!("{name}={}", pair[eq + 1..].trim())];
    out.extend(attrs.iter().filter(|a| !DOMAIN.is_match(a)).map(|a| a.trim()).filter(|a| !a.is_empty()).map(str::to_string));
    Some((out.join("; "), name.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists() {
        assert!(is_kmerhosting_cookie("kh_anything"));
        assert!(is_kmerhosting_cookie("__Host-KH_locale"));
        assert!(!is_kmerhosting_cookie("laravel_session"));
        assert!(is_parent_domain_cookie("_ga_XYZ"));
        assert!(is_parent_domain_cookie("cookieconsent"));
        assert!(is_parent_domain_cookie("sb-abc-auth-token"));
        assert!(!is_parent_domain_cookie("XSRF-TOKEN"));
    }

    #[test]
    fn inbound() {
        let known: HashSet<String> = ["_ga".to_string()].into();
        assert_eq!(inbound_cookies(&[], &known), None);
        assert_eq!(inbound_cookies(&[""], &known), None);
        assert_eq!(
            inbound_cookies(&["a=1; kh_ref=x; _ga=2; _gid=3; =bad; noeq; XSRF-TOKEN=t=="], &known).as_deref(),
            Some("a=1; _ga=2; XSRF-TOKEN=t==")
        );
        // Legacy rvp_ names, unless the plain name came too.
        assert_eq!(inbound_cookies(&["rvp_sess=old; __Host-rvp_x=1; rvp_kh_ref=no"], &HashSet::new()).as_deref(), Some("sess=old; __Host-x=1"));
        assert_eq!(inbound_cookies(&["rvp_sess=old", "sess=new"], &HashSet::new()).as_deref(), Some("sess=new"));
        assert_eq!(inbound_cookies(&["kh_locale=fr"], &HashSet::new()), None);
    }

    #[test]
    fn outbound() {
        assert_eq!(
            outbound_cookie("sid=abc; Domain=.example.com; Path=/; HttpOnly"),
            Some(("sid=abc; Path=/; HttpOnly".into(), "sid".into()))
        );
        assert_eq!(outbound_cookie("__Host-x=1; domain=example.com; Secure"), None);
        assert_eq!(outbound_cookie("__Host-x=1; Secure; Path=/").map(|c| c.0), Some("__Host-x=1; Secure; Path=/".into()));
        assert_eq!(outbound_cookie("kh_ref=1"), None);
        assert_eq!(outbound_cookie("=1"), None);
        assert_eq!(outbound_cookie("novalue"), None);
        assert_eq!(outbound_cookie(" a = b ;;").map(|c| c.0), Some("a=b".into()));
    }

    fn app() -> AppState {
        let dir = std::env::temp_dir().join(format!("rv-cookies-{}", crate::util::random_hex(6)));
        AppState::new(crate::config::Config::for_tests(dir)).unwrap()
    }

    #[tokio::test]
    async fn remembers_names() {
        let app = app();
        assert!(known_names(&app, "abcdefgh", 5173).is_empty());
        remember_names(&app, "abcdefgh", 5173, &["a".into(), "b".into()]);
        remember_names(&app, "abcdefgh", 5173, &["a".into()]);
        assert_eq!(known_names(&app, "abcdefgh", 5173), ["a".to_string(), "b".to_string()].into());
        // From the database after the cache is gone (oldest first).
        app.workspace.cookies.0.lock().unwrap().clear();
        assert_eq!(known_names(&app, "abcdefgh", 5173).len(), 2);
        let many: Vec<String> = (0..MAX_NAMES + 5).map(|i| format!("n{i}")).collect();
        remember_names(&app, "abcdefgh", 5173, &many);
        let known = known_names(&app, "abcdefgh", 5173);
        assert_eq!(known.len(), MAX_NAMES);
        assert!(!known.contains("a") && known.contains(&format!("n{}", MAX_NAMES + 4)));
        assert!(known_names(&app, "abcdefgh", 3000).is_empty());
        assert_eq!(forget_orphan_names(&app), MAX_NAMES);
        assert!(known_names(&app, "abcdefgh", 5173).is_empty());
        remember_names(&app, "abcdefgh", 80, &["x".into()]);
        assert_eq!(forget_names(&app, "abcdefgh"), 1);
        assert!(known_names(&app, "abcdefgh", 80).is_empty());
    }
}
