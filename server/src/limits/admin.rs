//! Admin endpoint for scripts/rv-admin.sh (port of `api/src/limits/admin.ts`): a server of its own on the
//! API container's loopback only (127.0.0.1:ADMIN_PORT, 3002), reached with `docker compose exec api wget …`.
//! Answers are plain-text tables (or JSON with ?json=1).

use axum::Router;
use axum::extract::State as AxState;
use axum::http::{Method, Uri};
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value, json};

use super::abuse::{heat_of, usage_of};
use super::config::LIMITS;
use super::identity::in_cidr;
use super::slots::{mem_available_mb, running_now, snapshot};
use super::store::{add_ban, list_bans, list_flags, owner_of, remove_ban};
use crate::config::{js_fmt, js_number, js_round, now_ms};
use crate::error::js_numbers;
use crate::state::{AppState, WeakAppState};
use crate::workspace::config::WS;
use crate::workspace::runtime::{destroy, get_workspace, last_activity, stop};

/// `ago(ms)`: "45s", "12m", "3.5h".
pub fn ago(ms: f64) -> String {
    let s = (ms / 1000.0).round().max(0.0);
    if s < 120.0 {
        format!("{s}s")
    } else if s < 7200.0 {
        format!("{}m", (s / 60.0).round())
    } else {
        format!("{:.1}h", s / 3600.0)
    }
}

/// `String(v)` as JavaScript prints a value.
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.as_f64().map(js_fmt).unwrap_or_else(|| n.to_string()),
        Value::String(s) => s.clone(),
        // Array.prototype.join(','): null and undefined become empty strings.
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// JavaScript string length (UTF-16 code units), as `padEnd` counts.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// A plain-text table of rows (columns from the first row's keys, upper-cased headers).
pub fn table(rows: &[Map<String, Value>]) -> String {
    let Some(first) = rows.first() else { return "(none)\n".into() };
    let cols: Vec<&String> = first.keys().collect();
    let cell = |r: &Map<String, Value>, c: &str| match r.get(c) {
        None | Some(Value::Null) => "-".to_string(),
        Some(v) => js_string(v),
    };
    let w: Vec<usize> = cols.iter().map(|c| rows.iter().map(|r| js_len(&cell(r, c))).fold(js_len(c), usize::max)).collect();
    let line = |vals: Vec<String>| {
        let padded: Vec<String> = vals.iter().enumerate().map(|(i, v)| format!("{v}{}", " ".repeat(w[i].saturating_sub(js_len(v))))).collect();
        padded.join("  ").trim_end().to_string()
    };
    let mut out = vec![line(cols.iter().map(|c| c.to_uppercase()).collect())];
    out.extend(rows.iter().map(|r| line(cols.iter().map(|c| cell(r, c)).collect())));
    out.join("\n") + "\n"
}

/// The text answer: JSON with `?json=1`, a table for a list, `key: value` lines for an object.
pub fn render(out: &Value, as_json: bool) -> String {
    let mut out = out.clone();
    js_numbers(&mut out);
    if as_json {
        return serde_json::to_string_pretty(&out).unwrap_or_else(|_| "null".into()) + "\n";
    }
    match &out {
        Value::Array(rows) => {
            let rows: Vec<Map<String, Value>> = rows.iter().map(|r| r.as_object().cloned().unwrap_or_default()).collect();
            table(&rows)
        }
        Value::Object(o) => {
            let lines: Vec<String> = o
                .iter()
                .map(|(k, v)| match v {
                    Value::Array(a) => {
                        let joined = a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(", ");
                        format!("{k}: {}", if joined.is_empty() { "-".into() } else { joined })
                    }
                    v => format!("{k}: {}", js_string(v)),
                })
                .collect();
            lines.join("\n") + "\n"
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".into()) + "\n",
    }
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()).unwrap_or_default()
}

type Fail = (u16, String);

fn fail(e: impl std::fmt::Display) -> Fail {
    (500, e.to_string())
}

/// The running workspaces with their usage, uptime, idle time, owner and CPU state.
async fn list(app: &AppState) -> Result<Value, Fail> {
    let ids = running_now(app, true).await.map_err(fail)?;
    let now = now_ms();
    let started: std::collections::HashMap<String, super::slots::StartedBy> = app.limits.slots.lock().started_by.clone();
    let rows = ids
        .iter()
        .map(|id| {
            let (u, h, o, by) = (usage_of(app, id), heat_of(app, id), owner_of(app, id), started.get(id));
            let last = last_activity(app, id).filter(|t| *t != 0);
            let browser: String = o.as_ref().and_then(|o| o.browser.clone()).or_else(|| by.and_then(|b| b.browser.clone())).unwrap_or_default().chars().take(12).collect();
            let state = match h {
                Some(Heat { throttled_at: Some(_), .. }) => "THROTTLED".to_string(),
                Some(Heat { hot_since: Some(t), .. }) => format!("hot {}", ago((now - t) as f64)),
                _ => "ok".into(),
            };
            json!({
                "id": id,
                "template": get_workspace(app, id).map_or_else(|| "?".to_string(), |w| w.template),
                "cpu": u.map_or_else(|| "?".to_string(), |u| format!("{}%", js_fmt(js_round(u.cpu * 100.0)))),
                "mem": u.map_or_else(|| "?".to_string(), |u| format!("{}M", js_fmt(u.mem_mb))),
                "up": by.map_or_else(|| "?".to_string(), |b| ago((now - b.at) as f64)),
                "idle": last.map_or_else(|| "?".to_string(), |t| ago((now - t) as f64)),
                "ip": o.as_ref().map(|o| o.ip.clone()).or_else(|| by.map(|b| b.key.clone())).unwrap_or_else(|| "?".into()),
                "browser": if browser.is_empty() { "-".to_string() } else { browser },
                "state": state,
            })
        })
        .collect();
    Ok(Value::Array(rows))
}

use super::abuse::Heat;

/// Handles one admin command: Ok(the answer as JSON), Err((status, message)).
pub async fn handle(app: &AppState, method: &str, path: &str, query: &[(String, String)]) -> Result<Value, Fail> {
    let q = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    let (cmd, a) = (parts.first().copied().unwrap_or(""), parts.get(1).copied().filter(|a| !a.is_empty()));
    match (method, cmd, a) {
        ("GET", "status", _) => {
            let s = snapshot(app);
            Ok(json!({
                "slots": s["slots"], "running": s["running"], "starting": s["starting"],
                "waiting": s["waiting"].as_array().map_or(0, Vec::len),
                "idleLimitMinutes": s["idleLimitMinutes"],
                // Infinity (no /proc/meminfo) prints as null here; the TS printed "Infinity" in text mode.
                "memAvailableMb": mem_available_mb().await,
                "minFreeMb": LIMITS.min_free_mb,
                "runsInFlight": app.limits.rates.runs.in_flight(),
                "instance": WS.instance,
            }))
        }
        ("GET", "list", _) => list(app).await,
        ("GET", "queue", _) => Ok(snapshot(app)["waiting"].clone()),
        ("GET", "bans", _) => {
            let bans = list_bans(app).map_err(fail)?;
            Ok(bans
                .into_iter()
                .map(|b| {
                    json!({
                        "id": b.id, "kind": b.kind, "value": b.value, "reason": b.reason,
                        "created_at": iso(b.created_at),
                        "expires_at": b.expires_at.map_or_else(|| "never".to_string(), iso),
                    })
                })
                .collect())
        }
        ("GET", "flags", _) => {
            let limit = js_number(q("limit").unwrap_or("50"));
            // better-sqlite3 binds a non-integer as REAL, which SQLite refuses for LIMIT.
            if !limit.is_finite() || limit.fract() != 0.0 {
                return Err((500, "datatype mismatch".into()));
            }
            let flags = list_flags(app, limit as i64).map_err(fail)?;
            Ok(flags
                .into_iter()
                .map(|f| json!({ "id": f.id, "ws": f.ws, "ip_key": f.ip_key, "browser": f.browser, "reason": f.reason, "created_at": iso(f.created_at) }))
                .collect())
        }
        ("GET", "owner", Some(a)) => Ok(owner_of(app, a).map_or(Value::Null, |o| json!(o))),
        ("POST", "stop" | "delete", Some(a)) => {
            if get_workspace(app, a).is_none() {
                return Err((404, format!("no workspace {a}")));
            }
            if cmd == "stop" {
                stop(app, a).await.map_err(fail)?;
            } else {
                destroy(app, a).await.map_err(fail)?;
            }
            let mut out = Map::new();
            out.insert("ok".into(), json!(true));
            out.insert(if cmd == "stop" { "stopped" } else { "deleted" }.into(), json!(a));
            Ok(Value::Object(out))
        }
        ("POST", "ban", Some(kind @ ("ip" | "browser"))) if q("value").is_some_and(|v| !v.is_empty()) => {
            let value = q("value").unwrap_or_default(); // an IP, an IPv6 /64 key, a CIDR range, or a browser id
            let hours = Some(js_number(q("hours").unwrap_or("0"))).filter(|h| *h != 0.0 && !h.is_nan());
            add_ban(app, kind, value, q("reason").unwrap_or("admin"), hours).map_err(fail)?;
            // Their running workspaces stop now.
            let mut stopped = vec![];
            for id in running_now(app, true).await.map_err(fail)? {
                let Some(o) = owner_of(app, &id) else { continue };
                let matches = if kind == "browser" { o.browser.as_deref() == Some(value) } else { in_cidr(&o.ip, value) || o.ip_key == value };
                if matches {
                    let _ = stop(app, &id).await;
                    stopped.push(id);
                }
            }
            Ok(json!({ "ok": true, "banned": format!("{kind} {value}"), "hours": hours.map_or(json!("forever"), |h| json!(h)), "stopped": stopped }))
        }
        ("POST", "unban", _) if q("value").is_some_and(|v| !v.is_empty()) => {
            let kind = if a == Some("browser") { "browser" } else { "ip" };
            Ok(json!({ "removed": remove_ban(app, q("value").unwrap_or_default(), kind).map_err(fail)? }))
        }
        ("GET", "link", Some(a)) => Ok(json!({ "exists": app.store.get(a).ok().flatten().is_some() })),
        _ => Err((404, "unknown command".into())),
    }
}

fn text(status: u16, body: String) -> Response {
    let status = axum::http::StatusCode::from_u16(status).unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    (status, [("content-type", "text/plain")], body).into_response()
}

async fn serve(AxState(weak): AxState<WeakAppState>, method: Method, uri: Uri) -> Response {
    let Some(app) = weak.upgrade() else { return text(503, "error: shutting down\n".into()) };
    let query: Vec<(String, String)> = url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()).into_owned().collect();
    let as_json = query.iter().find(|(k, _)| k == "json").is_some_and(|(_, v)| !v.is_empty());
    match handle(&app, method.as_str(), uri.path(), &query).await {
        Ok(out) => text(200, render(&out, as_json)),
        Err((status, msg)) => text(status, format!("error: {msg}\n")),
    }
}

/// Binds 127.0.0.1:ADMIN_PORT and serves the admin commands. Spawns; returns at once.
pub fn start_admin_server(app: &AppState) {
    let weak = app.downgrade();
    let port = LIMITS.admin_port as u16;
    tokio::spawn(async move {
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(l) => l,
            Err(e) => return tracing::error!("{e}"),
        };
        tracing::info!("admin endpoint on 127.0.0.1:{port}");
        let router = Router::new().fallback(serve).with_state(weak);
        if let Err(e) = axum::serve(listener, router).await {
            tracing::error!("{e}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(v: Value) -> Vec<Map<String, Value>> {
        v.as_array().unwrap().iter().map(|r| r.as_object().unwrap().clone()).collect()
    }

    #[test]
    fn ago_units() {
        assert_eq!(ago(45_000.0), "45s");
        assert_eq!(ago(-5.0), "0s");
        assert_eq!(ago(119_400.0), "119s");
        assert_eq!(ago((12 * 60_000_i64) as f64), "12m");
        assert_eq!(ago(3.5 * 3_600_000.0), "3.5h");
    }

    #[test]
    fn tables() {
        assert_eq!(table(&[]), "(none)\n");
        let t = table(&rows(json!([
            { "id": "aaaaaaaa", "cpu": "12%", "ip": null },
            { "id": "b", "cpu": "100%", "ip": "203.0.113.7" },
        ])));
        assert_eq!(t, "ID        CPU   IP\naaaaaaaa  12%   -\nb         100%  203.0.113.7\n");
        // Columns come from the first row; missing cells print as "-".
        assert_eq!(table(&rows(json!([{ "a": 1 }, { "b": 2 }]))), "A\n1\n-\n");
    }

    #[test]
    fn renders() {
        let o = json!({ "ok": true, "banned": "ip 1.2.3.4", "hours": "forever", "stopped": [], "n": 2.0, "list": ["a", "b"] });
        assert_eq!(render(&o, false), "ok: true\nbanned: ip 1.2.3.4\nhours: forever\nstopped: -\nn: 2\nlist: a, b\n");
        assert_eq!(render(&json!({ "n": 30.0 }), true), "{\n  \"n\": 30\n}\n");
        assert_eq!(render(&Value::Null, false), "null\n");
        assert_eq!(render(&json!([]), false), "(none)\n");
    }

    fn app() -> AppState {
        let dir = std::env::temp_dir().join(format!("rv-admin-{}", crate::util::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        AppState::new(crate::config::Config::for_tests(dir)).unwrap()
    }

    fn qs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[tokio::test]
    async fn commands() {
        let app = app();
        assert_eq!(handle(&app, "GET", "/nope", &[]).await, Err((404, "unknown command".into())));
        assert_eq!(handle(&app, "GET", "/queue", &[]).await, Ok(json!([])));
        assert_eq!(handle(&app, "GET", "/owner/aaaaaaaa", &[]).await, Ok(Value::Null));
        assert_eq!(handle(&app, "GET", "/link/aaaaaaaa", &[]).await, Ok(json!({ "exists": false })));
        assert_eq!(handle(&app, "POST", "/stop/aaaaaaaa", &[]).await, Err((404, "no workspace aaaaaaaa".into())));
        let status = handle(&app, "GET", "/status", &[]).await.unwrap();
        assert_eq!(status.as_object().unwrap().keys().collect::<Vec<_>>(), [
            "slots", "running", "starting", "waiting", "idleLimitMinutes", "memAvailableMb", "minFreeMb", "runsInFlight", "instance"
        ]);
        // A ban without a value is no command.
        assert_eq!(handle(&app, "POST", "/ban/ip", &[]).await, Err((404, "unknown command".into())));
        assert_eq!(handle(&app, "GET", "/bans", &[]).await, Ok(json!([])));
        assert_eq!(handle(&app, "POST", "/unban/ip", &qs(&[("value", "1")])).await, Ok(json!({ "removed": 0 })));
        assert_eq!(handle(&app, "GET", "/flags", &qs(&[("limit", "x")])).await.unwrap_err().0, 500);
        assert_eq!(handle(&app, "GET", "/flags", &[]).await, Ok(json!([])));
    }
}
