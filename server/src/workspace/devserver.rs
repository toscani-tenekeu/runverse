//! The dev server: a command run detached in the workspace under a small supervisor (port of
//! `api/src/workspace/devserver.ts`). Its output goes to /tmp/.rv-dev/log, which the "dev server" terminal
//! tab follows. Routes: GET/PUT /api/workspaces/{id}/dev, POST /api/workspaces/{id}/dev/{action}.

use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::config::container_name;
use super::docker::ExecOutput;
use super::routes::load;
use super::runtime::{self, is_running, touch};
use super::templates::template_by_id;
use crate::body::Body;
use crate::error::{ApiError, ApiResult, json_response};
use crate::state::AppState;
use crate::validate::validate;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DevSettings {
    pub autostart: bool,
    pub command: String,
}

/// `{ state: 'running' | 'stopped' | 'exited', exitCode? }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevStatus {
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
}

/// The command the "dev server" terminal tab runs (follows the log).
pub const DEV_LOG_COMMAND: [&str; 3] = [
    "sh",
    "-c",
    "mkdir -p /tmp/.rv-sessions /tmp/.rv-dev; [ -n \"$RV_SESSION\" ] && echo $$ > \"/tmp/.rv-sessions/$RV_SESSION\"; touch /tmp/.rv-dev/log; exec tail -n 400 -F /tmp/.rv-dev/log 2>/dev/null",
];

/// What "Start on open" runs for each template unless the owner changes it. Servers listen on all addresses.
const DEFAULTS: &[(&str, &str)] = &[
    ("laravel", "php artisan serve --host=0.0.0.0 --port=8000"),
    ("php", "php -S 0.0.0.0:8080"),
    ("react", "npm run dev -- --host 0.0.0.0"),
    ("vue", "npm run dev -- --host 0.0.0.0"),
    ("svelte", "npm run dev -- --host 0.0.0.0"),
    ("next", "npm run dev -- --hostname 0.0.0.0"),
    ("express", "npm run dev"),
    ("django", "python manage.py runserver 0.0.0.0:8000"),
    ("flask", "flask --app app run --debug --host 0.0.0.0 --port 5000"),
    ("fastapi", "fastapi dev main.py --host 0.0.0.0 --port 8000"),
];

/// What "Start on open" runs for a template unless the owner changes it.
pub fn default_command(template: &str) -> String {
    DEFAULTS
        .iter()
        .find(|(t, _)| *t == template)
        .map(|(_, c)| c.to_string())
        .or_else(|| template_by_id(template).map(|t| t.dev.to_string()))
        .unwrap_or_default()
}

fn stored(app: &AppState, id: &str) -> Option<(i64, String)> {
    use rusqlite::OptionalExtension;
    app.store
        .with_conn(|c| c.query_row("SELECT autostart, command FROM workspace_dev WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional())
        .ok()
        .flatten()
}

fn upsert(app: &AppState, id: &str, autostart: i64, command: &str) {
    let r = app.store.with_conn(|c| {
        c.execute(
            "INSERT INTO workspace_dev (id, autostart, command) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET autostart = excluded.autostart, command = excluded.command",
            rusqlite::params![id, autostart, command],
        )
    });
    if let Err(e) = r {
        tracing::error!("{e}");
    }
}

pub fn dev_settings(app: &AppState, id: &str, template: &str) -> DevSettings {
    match stored(app, id) {
        Some((autostart, command)) => DevSettings { autostart: autostart != 0, command },
        None => DevSettings { autostart: false, command: default_command(template) },
    }
}

pub fn save_dev_settings(app: &AppState, id: &str, s: &DevSettings) {
    upsert(app, id, i64::from(s.autostart), &s.command);
}

pub fn forget_dev_settings(app: &AppState, id: &str) {
    let _ = app.store.with_conn(|c| c.execute("DELETE FROM workspace_dev WHERE id = ?", [id]));
}

/// A copy of a workspace keeps its dev server settings.
pub fn copy_dev_settings(app: &AppState, from: &str, to: &str) {
    if let Some((autostart, command)) = stored(app, from) {
        upsert(app, to, autostart, &command);
    }
}

// The supervisor, run inside the container as the workspace user. `setsid` puts the dev server in its
// own session and process group: closing a terminal (SIGHUP to that shell's jobs) doesn't reach it, and
// Stop ends the whole group (npm -> node -> vite). The log is trimmed to its last 256 KB past 2 MB.
const SUPERVISOR: &str = r#"
D=/tmp/.rv-dev
mkdir -p "$D"
alive() { [ -f "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; }
case "$1" in
start)
  if alive; then echo running; exit 0; fi
  printf '%s' "$2" > "$D/cmd"
  rm -f "$D/exit"
  printf '\n\033[2m$ %s\033[0m\n' "$2" >> "$D/log"
  setsid bash -c '
    D=/tmp/.rv-dev
    echo $$ > "$D/pid"
    cd /workspace 2>/dev/null || cd "$HOME"
    [ -f /etc/profile.d/runverse.sh ] && . /etc/profile.d/runverse.sh
    bash -c "$(cat "$D/cmd")" >> "$D/log" 2>&1 < /dev/null &
    child=$!
    ( while kill -0 $child 2>/dev/null; do
        sleep 15
        if [ "$(stat -c %s "$D/log" 2>/dev/null || echo 0)" -gt 2097152 ]; then
          tail -c 262144 "$D/log" > "$D/log.t" && cat "$D/log.t" > "$D/log"; rm -f "$D/log.t"
        fi
      done ) &
    wait $child
    code=$?
    echo $code > "$D/exit"
    printf "\n\033[2m[The dev server stopped, exit code %s.]\033[0m\n" $code >> "$D/log"
    rm -f "$D/pid"
  ' > /dev/null 2>&1 < /dev/null &
  echo started
  ;;
stop)
  if alive; then
    p=$(cat "$D/pid")
    kill -TERM -"$p" 2>/dev/null
    for i in 1 2 3 4 5 6 7 8 9 10 11 12; do kill -0 -"$p" 2>/dev/null || break; sleep 0.25; done
    kill -KILL -"$p" 2>/dev/null
    printf '\n\033[2m[Stopped.]\033[0m\n' >> "$D/log"
  fi
  rm -f "$D/pid"
  ;;
status)
  if alive; then echo running; elif [ -f "$D/exit" ]; then echo "exited $(cat "$D/exit")"; else echo stopped; fi
  ;;
esac
"#;

async fn supervise(app: &AppState, id: &str, action: &str, command: &str) -> anyhow::Result<ExecOutput> {
    let cmd = ["sh", "-c", SUPERVISOR, "rv-dev", action, command];
    Ok(app.workspace.docker.exec_input(&container_name(id), &cmd, None, Duration::from_secs(20)).await?)
}

/// The supervisor's `status` output as a [`DevStatus`].
fn parse_status(out: &str) -> DevStatus {
    if out == "running" {
        return DevStatus { state: "running", exit_code: None };
    }
    let code = out.strip_prefix("exited ").map(|r| r.bytes().take_while(u8::is_ascii_digit).collect::<Vec<u8>>()).filter(|d| !d.is_empty());
    match code {
        Some(d) => DevStatus { state: "exited", exit_code: Some(String::from_utf8_lossy(&d).parse::<f64>().map(|n| n as i64).unwrap_or(i64::MAX)) },
        None => DevStatus { state: "stopped", exit_code: None },
    }
}

pub async fn dev_status(app: &AppState, id: &str) -> DevStatus {
    if !is_running(app, id).await.unwrap_or(false) {
        return DevStatus { state: "stopped", exit_code: None };
    }
    let out = supervise(app, id, "status", "").await.map(|r| r.output.trim().to_string()).unwrap_or_default();
    parse_status(&out)
}

pub async fn start_dev(app: &AppState, id: &str, command: &str) -> anyhow::Result<()> {
    if command.trim().is_empty() {
        anyhow::bail!("Set a command for the dev server first.");
    }
    let r = supervise(app, id, "start", command).await?;
    if r.code != 0 {
        let out = r.output.trim();
        anyhow::bail!("{}", if out.is_empty() { "The dev server could not start." } else { out });
    }
    Ok(())
}

pub async fn stop_dev(app: &AppState, id: &str) -> anyhow::Result<()> {
    supervise(app, id, "stop", "").await?;
    Ok(())
}

/// "Start on open": runs when the workspace starts, and for running workspaces when the API starts.
async fn autostart(app: &AppState, id: &str, template: Option<&str>) {
    let Some(template) = template else { return };
    let s = dev_settings(app, id, template);
    if !s.autostart || s.command.trim().is_empty() {
        return;
    }
    if let Err(e) = start_dev(app, id, &s.command).await {
        tracing::warn!(id, err = %format!("{e:#}"), "dev server autostart failed");
    }
}

/// Called by `runtime::start` when a workspace's container has just started (`onStart` in the TS):
/// "Start on open". Spawns its work; never fails.
pub fn on_start(app: &AppState, id: &str, template: &str) {
    let (app, id, template) = (app.clone(), id.to_string(), template.to_string());
    tokio::spawn(async move { autostart(&app, &id, Some(&template)).await });
}

/// At startup: forget settings of deleted workspaces, autostart dev servers of running ones.
pub async fn init(app: &AppState) {
    let _ = app.store.with_conn(|c| c.execute_batch("DELETE FROM workspace_dev WHERE id NOT IN (SELECT id FROM workspaces)"));
    for id in runtime::running(app).await.unwrap_or_default() {
        let template = runtime::get_workspace(app, &id).map(|w| w.template);
        autostart(app, &id, template.as_deref()).await;
    }
}

fn with_status(settings: &DevSettings, extra: Option<(&str, Value)>, status: &DevStatus) -> Value {
    let mut m = Map::new();
    m.insert("autostart".into(), json!(settings.autostart));
    m.insert("command".into(), json!(settings.command));
    if let Some((k, v)) = extra {
        m.insert(k.into(), v);
    }
    m.insert("state".into(), json!(status.state));
    if let Some(code) = status.exit_code {
        m.insert("exitCode".into(), json!(code));
    }
    Value::Object(m)
}

pub async fn get_dev(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> ApiResult {
    let w = load(&app, &id, &headers, false)?;
    let settings = dev_settings(&app, &w.id, &w.ws.template);
    let status = dev_status(&app, &w.id).await;
    Ok(json_response(200, &with_status(&settings, Some(("defaultCommand", json!(default_command(&w.ws.template)))), &status)))
}

static PUT_SCHEMA: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
    json!({
        "type": "object", "required": ["autostart", "command"], "additionalProperties": false,
        "properties": { "autostart": { "type": "boolean" }, "command": { "type": "string", "maxLength": 500 } },
    })
});

/// `command.replace(/[\r\n]+/g, ' ').trim()`.
fn one_line(command: &str) -> String {
    let mut out = String::with_capacity(command.len());
    let mut in_break = false;
    for c in command.chars() {
        if c == '\r' || c == '\n' {
            if !in_break {
                out.push(' ');
            }
            in_break = true;
        } else {
            out.push(c);
            in_break = false;
        }
    }
    js_trim(&out).to_string()
}

/// `String.prototype.trim` (JS white space and line terminators).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

pub async fn put_dev(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: Body) -> ApiResult {
    let mut v = body.0.into_value();
    validate(&PUT_SCHEMA, &mut v, "body").map_err(|m| ApiError::new(400, m))?;
    let w = load(&app, &id, &headers, true)?;
    let autostart = v["autostart"].as_bool().unwrap_or(false);
    let command = one_line(v["command"].as_str().unwrap_or(""));
    if autostart && command.is_empty() {
        return Err(ApiError::new(400, "Set a command for the dev server first."));
    }
    save_dev_settings(&app, &w.id, &DevSettings { autostart, command });
    Ok(json_response(200, &dev_settings(&app, &w.id, &w.ws.template)))
}

pub async fn dev_action(State(app): State<AppState>, Path((id, action)): Path<(String, String)>, headers: HeaderMap, _body: Body) -> ApiResult {
    let w = load(&app, &id, &headers, true)?;
    if !["start", "stop", "restart"].contains(&action.as_str()) {
        return Err(ApiError::new(404, "Unknown action."));
    }
    if !is_running(&app, &w.id).await.map_err(ApiError::internal)? {
        return Err(ApiError::new(409, "Start the workspace first."));
    }
    touch(&app, &w.id);
    let work = async {
        if action != "start" {
            stop_dev(&app, &w.id).await?;
        }
        if action != "stop" {
            start_dev(&app, &w.id, &dev_settings(&app, &w.id, &w.ws.template).command).await?;
        }
        Ok::<_, anyhow::Error>(())
    };
    if let Err(e) = work.await {
        return Err(ApiError::new(400, format!("{e:#}")));
    }
    Ok(json_response(200, &dev_status(&app, &w.id).await))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults() {
        assert_eq!(default_command("react"), "npm run dev -- --host 0.0.0.0");
        assert_eq!(default_command("go"), "go run .");
        assert_eq!(default_command("nope"), "");
    }

    #[test]
    fn statuses() {
        assert_eq!(parse_status("running"), DevStatus { state: "running", exit_code: None });
        assert_eq!(parse_status("exited 137"), DevStatus { state: "exited", exit_code: Some(137) });
        assert_eq!(parse_status("stopped"), DevStatus { state: "stopped", exit_code: None });
        assert_eq!(parse_status(""), DevStatus { state: "stopped", exit_code: None });
        assert_eq!(serde_json::to_string(&parse_status("exited 1")).unwrap(), r#"{"state":"exited","exitCode":1}"#);
    }

    #[test]
    fn commands() {
        assert_eq!(one_line("  npm run dev\r\n\n--port 3000 \n"), "npm run dev --port 3000");
    }

    #[tokio::test]
    async fn settings() {
        let dir = std::env::temp_dir().join(format!("rv-dev-{}", crate::util::random_hex(6)));
        let app = AppState::new(crate::config::Config::for_tests(dir)).unwrap();
        assert_eq!(dev_settings(&app, "abcdefgh", "flask"), DevSettings { autostart: false, command: default_command("flask") });
        save_dev_settings(&app, "abcdefgh", &DevSettings { autostart: true, command: "make run".into() });
        copy_dev_settings(&app, "abcdefgh", "bbbbbbbb");
        copy_dev_settings(&app, "nothere1", "cccccccc");
        assert_eq!(dev_settings(&app, "bbbbbbbb", "flask"), DevSettings { autostart: true, command: "make run".into() });
        assert_eq!(dev_settings(&app, "cccccccc", "go").command, "go run .");
        forget_dev_settings(&app, "abcdefgh");
        assert!(!dev_settings(&app, "abcdefgh", "flask").autostart);
        let body = with_status(&dev_settings(&app, "bbbbbbbb", "flask"), Some(("defaultCommand", json!("x"))), &parse_status("exited 2"));
        assert_eq!(body.to_string(), r#"{"autostart":true,"command":"make run","defaultCommand":"x","state":"exited","exitCode":2}"#);
    }
}
