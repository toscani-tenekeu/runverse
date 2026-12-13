//! Port of `api/src/server.ts`: the core routes (auth, health, version, languages, run, terminal, share
//! links), the global hooks (sign-in, CSRF), Fastify's 404 and error behaviour, the layer stack that
//! puts every group's routes and hooks together, and the startup sequence.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::LazyLock;
use std::time::Duration;

use axum::Router;
use axum::extract::{DefaultBodyLimit, Path, Request, State};
use axum::http::{HeaderMap, Method, header};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use regex::Regex;
use serde_json::{Map, Value, json};
use tower_http::catch_panic::CatchPanicLayer;

use crate::body::Body;
use crate::config::{Config, now_ms, origin_of};
use crate::error::{ApiError, ApiResult, INTERNAL_MESSAGE, json_response, message, no_content};
use crate::harness::{harness_for, split_response};
use crate::hosted::Req;
use crate::languages::{Kind, LANGUAGES, by_id};
use crate::limits::identity::Visitor;
use crate::piston::{ExecuteRequest, PistonResult, PistonRuntime, Stage};
use crate::ratelimit::{HOUR, MINUTE, rate_limit};
use crate::state::AppState;
use crate::store::{CodeFile, LinkKind, Snippet};
use crate::validate::validate;
use crate::workspace::config::WS;
use crate::{db, fuel, limits, workspace};

pub const MAX_FILES: usize = 2000;
/// Up to 5 levels of folders: "src/lib/util.py". Segments can't start with a dot, so no "..".
pub const PATH: &str = r"^([A-Za-z0-9_][A-Za-z0-9_.-]{0,63}/){0,4}[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$";
static PATH_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(PATH).unwrap());
static LINK_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9]{8}$").unwrap());
static ACCOUNT_COOKIE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|;\s*)(?:__Host-)?rv_account=").unwrap());

const TERM_MARK: &str = "\u{1e}__RV_CWD__";
const RUNTIMES_TTL_MS: i64 = 30_000;

const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 24 * HOUR_MS;
/// How long a share link lives; the visitor picks one, 30 days at most.
pub const EXPIRY: [(&str, i64); 6] =
    [("1h", HOUR_MS), ("1d", DAY_MS), ("7d", 7 * DAY_MS), ("15d", 15 * DAY_MS), ("20d", 20 * DAY_MS), ("30d", 30 * DAY_MS)];

// ---- Schemas (Ajv, as Fastify compiled them) ----

fn files_schema() -> Value {
    json!({
        "type": "array",
        "minItems": 1,
        "maxItems": MAX_FILES,
        "items": {
            "type": "object",
            "required": ["name", "content"],
            "additionalProperties": false,
            "properties": {
                "name": { "type": "string", "maxLength": 200, "pattern": PATH },
                "content": { "type": "string" },
            },
        },
    })
}

fn folders_schema() -> Value {
    json!({ "type": "array", "maxItems": MAX_FILES, "default": [], "items": { "type": "string", "maxLength": 200, "pattern": PATH } })
}

static LOGIN_BODY: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "type": "object", "required": ["username", "password"], "additionalProperties": false,
        "properties": { "username": { "type": "string", "maxLength": 100 }, "password": { "type": "string", "maxLength": 200 } },
    })
});

static CODE_BODY: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "type": "object",
        "required": ["language", "files"],
        "additionalProperties": false,
        "properties": {
            "language": { "type": "string", "maxLength": 32 },
            "folders": folders_schema(),
            "stdin": { "type": "string", "maxLength": 64 * 1024, "default": "" },
            "request": {
                "type": "object",
                "required": ["method", "path"],
                "additionalProperties": false,
                "properties": {
                    "method": { "type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] },
                    "path": { "type": "string", "minLength": 1, "maxLength": 4096, "pattern": "^/" },
                    "headers": { "type": "object", "default": {}, "maxProperties": 50, "additionalProperties": { "type": "string", "maxLength": 8192 } },
                    "body": { "type": "string", "maxLength": 10 * 1024 * 1024, "default": "" },
                },
            },
            "files": files_schema(),
        },
    })
});

static SHARE_BODY: LazyLock<Value> = LazyLock::new(|| {
    let mut s = CODE_BODY.clone();
    let props = s["properties"].as_object_mut().unwrap();
    props.shift_remove("request");
    props.insert(
        "expiresIn".into(),
        json!({ "type": "string", "enum": EXPIRY.iter().map(|(k, _)| *k).collect::<Vec<_>>(), "default": "7d" }),
    );
    s
});

static TERMINAL_BODY: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "type": "object",
        "required": ["files", "command"],
        "additionalProperties": false,
        "properties": {
            "files": files_schema(),
            "folders": folders_schema(),
            "cwd": { "type": "string", "maxLength": 200, "default": "", "pattern": format!("^({})?$", &PATH[1..PATH.len() - 1]) },
            "command": { "type": "string", "minLength": 1, "maxLength": 4000 },
            "language": { "type": "string", "maxLength": 32 },
        },
    })
});

/// The parsed body checked against a route schema: a 400 `{message}` like Fastify's validation errors.
fn checked(body: Body, schema: &Value) -> Result<Value, ApiError> {
    let mut v = body.0.into_value();
    validate(schema, &mut v, "body").map_err(|m| ApiError::new(400, m))?;
    Ok(v)
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn files_of(v: &Value) -> Vec<CodeFile> {
    serde_json::from_value(v.get("files").cloned().unwrap_or(Value::Null)).unwrap_or_default()
}

fn strings_of(v: &Value, key: &str) -> Vec<String> {
    serde_json::from_value(v.get(key).cloned().unwrap_or(Value::Null)).unwrap_or_default()
}

// ---- Shared checks ----

/// Checks for /run, /terminal and /snippets beyond what the JSON schema covers.
pub fn check_code(config: &Config, language: &str, files: &[CodeFile]) -> Option<String> {
    if by_id(language).is_none() {
        return Some(format!("Unknown language \"{language}\"."));
    }
    let names: HashSet<&str> = files.iter().map(|f| f.name.as_str()).collect();
    if files.iter().any(|f| f.name.starts_with("__rv_")) {
        return Some("File names starting with __rv_ are reserved by Runverse.".into());
    }
    if names.len() != files.len() {
        return Some("Two files have the same name.".into());
    }
    // name.slice(0, name.lastIndexOf('/')): without a '/', that is slice(0, -1), the name minus its last
    // character (kept as the TypeScript did it).
    let clash = files.iter().find(|f| {
        let parent = match f.name.rfind('/') {
            Some(i) => &f.name[..i],
            None => &f.name[..f.name.len().saturating_sub(1)],
        };
        names.contains(parent)
    });
    if let Some(c) = clash {
        return Some(format!("{} is inside a folder that has the same name as a file.", c.name));
    }
    let total: usize = files.iter().map(|f| f.content.len()).sum();
    if total as f64 > config.max_total_bytes {
        return Some(format!(
            "Your files are too large ({} MB max in total).",
            crate::config::js_fmt(config.max_workspace_mb)
        ));
    }
    None
}

/// Piston's gcc package appends ".c"/".cpp" to every file before compiling them all. Strip that extension
/// from sources up front, point #includes at the renamed headers, and map the names back in the output.
pub struct Adapted {
    pub files: Vec<CodeFile>,
    tidy: Option<(Regex, Regex, String)>,
}

impl Adapted {
    pub fn tidy(&self, s: &str) -> String {
        match &self.tidy {
            None => s.to_string(),
            Some((chmod, names, _)) => {
                let s = chmod.replace_all(s, "");
                names.replace_all(&s, "$1").into_owned()
            }
        }
    }
}

pub fn adapt_files(id: &str, files: Vec<CodeFile>) -> Result<Adapted, String> {
    let ext = match id {
        "c" => ".c",
        "cpp" => ".cpp",
        _ => return Ok(Adapted { files, tidy: None }),
    };
    if let Some(nested) = files.iter().find(|f| f.name.contains('/') && f.name.ends_with(ext)) {
        return Err(format!("Put {ext} files at the top level. Only headers can go in folders ({}).", nested.name));
    }
    let headers: Vec<String> = files.iter().filter(|f| !f.name.ends_with(ext)).map(|f| regex::escape(&f.name)).collect();
    let includes = (!headers.is_empty()).then(|| Regex::new(&format!(r#"(#\s*include\s*")({})""#, headers.join("|"))).unwrap());
    let chmod = Regex::new(r"(?m)^chmod: cannot access 'a\.out'.*\n?").unwrap();
    let all: Vec<String> = files.iter().map(|f| regex::escape(&f.name)).collect();
    let names = Regex::new(&format!(r"({}){}\b", all.join("|"), regex::escape(ext))).unwrap();
    let files = files
        .into_iter()
        .map(|f| CodeFile {
            name: f.name.strip_suffix(ext).map(str::to_string).unwrap_or(f.name.clone()),
            content: match &includes {
                Some(re) => re.replace_all(&f.content, format!("${{1}}${{2}}{ext}\"").as_str()).into_owned(),
                None => f.content,
            },
        })
        .collect();
    Ok(Adapted { files, tidy: Some((chmod, names, ext.to_string())) })
}

/// Installed runtimes change only when someone runs languages.sh, so a short cache is enough.
async fn installed(app: &AppState) -> anyhow::Result<Vec<PistonRuntime>> {
    if let Some((at, list)) = app.runtimes.lock().unwrap().as_ref()
        && now_ms() - at <= RUNTIMES_TTL_MS
    {
        return Ok(list.clone());
    }
    let list = app.piston.runtimes().await?;
    *app.runtimes.lock().unwrap() = Some((now_ms(), list.clone()));
    Ok(list)
}

/// Hosted plans: a run needs fuel in the tank (402 otherwise).
fn fuel_gate(app: &AppState, headers: &HeaderMap, visitor: &Visitor) -> Result<(), ApiError> {
    app.hosted().run_gate(Req { headers, visitor }).map_err(|e| ApiError::json(402, e.body()))
}

/// Burns fuel for the processor time Piston measured, and its memory for that long.
fn charge(app: &AppState, headers: &HeaderMap, visitor: &Visitor, result: &PistonResult) {
    let t = |s: &Option<Stage>, f: fn(&Stage) -> Option<f64>| s.as_ref().and_then(f).unwrap_or(0.0);
    let cpu = t(&result.run, |s| s.cpu_time) + t(&result.compile, |s| s.cpu_time);
    let wall = t(&result.run, |s| s.wall_time) + t(&result.compile, |s| s.wall_time);
    if let Err(e) = app.hosted().charge_run(Req { headers, visitor }, cpu, wall) {
        tracing::error!("{e:#}");
    }
}

/// `https` when the last X-Forwarded-Proto says so (Fastify's `req.protocol` with trustProxy).
fn is_https(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|p| p.rsplit(',').next().unwrap_or("").trim() == "https")
        .unwrap_or(false)
}

fn session_cookie(value: &str, max_age: i64, secure: bool) -> String {
    format!(
        "{}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{}",
        crate::auth::COOKIE,
        if secure { "; Secure" } else { "" }
    )
}

fn cookie_header(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::COOKIE).and_then(|v| v.to_str().ok())
}

fn ok(v: Value) -> Response {
    json_response(200, &v)
}

// ---- Routes ----

async fn auth_me(State(app): State<AppState>, headers: HeaderMap) -> ApiResult {
    if !app.auth.is_enabled()? {
        return Ok(ok(json!({ "authEnabled": false, "authenticated": true })));
    }
    let authenticated = app.auth.valid_session(cookie_header(&headers))?;
    let mut body = json!({ "authEnabled": true, "authenticated": authenticated });
    if authenticated {
        body["username"] = Value::String(app.auth.username()?);
    }
    Ok(ok(body))
}

async fn auth_login(State(app): State<AppState>, headers: HeaderMap, body: Body) -> ApiResult {
    let body = checked(body, &LOGIN_BODY)?;
    if !app.auth.is_enabled()? {
        return Ok(ok(json!({ "ok": true })));
    }
    if !app.auth.check_login(str_of(&body, "username"), str_of(&body, "password"))? {
        return Ok(message(401, "Wrong username or password."));
    }
    let session = app.auth.new_session()?;
    let mut res = ok(json!({ "ok": true }));
    let cookie = session_cookie(&session.value, session.max_age, is_https(&headers));
    res.headers_mut().insert(header::SET_COOKIE, cookie.parse().map_err(ApiError::internal)?);
    Ok(res)
}

async fn auth_logout(headers: HeaderMap, _body: Body) -> ApiResult {
    let mut res = ok(json!({ "ok": true }));
    let cookie = session_cookie("", 0, is_https(&headers));
    res.headers_mut().insert(header::SET_COOKIE, cookie.parse().map_err(ApiError::internal)?);
    Ok(res)
}

async fn health() -> Response {
    ok(json!({ "ok": true }))
}

async fn version(State(app): State<AppState>) -> Response {
    ok(json!({ "version": app.config.version, "commit": app.config.commit }))
}

async fn languages(State(app): State<AppState>) -> ApiResult {
    let list = installed(&app).await?;
    let out: Vec<Value> = LANGUAGES
        .iter()
        .map(|l| {
            let mut v = serde_json::to_value(l).unwrap_or(Value::Null);
            let m = v.as_object_mut().unwrap();
            m.shift_remove("pkg");
            // Browser languages and frameworks need nothing on the server.
            if l.runtime.is_empty() {
                m.insert("installed".into(), Value::Bool(true));
                m.insert("version".into(), Value::Null);
            } else {
                let rt = list.iter().find(|r| r.language == l.runtime);
                m.insert("installed".into(), Value::Bool(rt.is_some()));
                m.insert("version".into(), rt.map(|r| Value::String(r.version.clone())).unwrap_or(Value::Null));
            }
            v
        })
        .collect();
    Ok(json_response(200, &out))
}

fn pick(stage: &Option<Stage>, tidy: impl Fn(&str) -> String) -> Option<Value> {
    stage.as_ref().map(|s| json!({ "stdout": tidy(&s.stdout), "stderr": tidy(&s.stderr), "code": s.code, "signal": s.signal }))
}

async fn run_code(State(app): State<AppState>, headers: HeaderMap, visitor: Visitor, body: Body) -> ApiResult {
    let body = checked(body, &CODE_BODY)?;
    let language = str_of(&body, "language");
    let files = files_of(&body);
    if let Some(e) = check_code(&app.config, language, &files) {
        return Err(ApiError::new(400, e));
    }
    let lang = by_id(language).expect("checked");
    if lang.runtime.is_empty() {
        return Err(ApiError::new(400, format!("{} runs in your browser, not on the server.", lang.name)));
    }
    let Some(rt) = installed(&app).await?.into_iter().find(|r| r.language == lang.runtime) else {
        return Err(ApiError::new(400, format!("{} is not installed on this server.", lang.name)));
    };
    let adapted = adapt_files(lang.id, files).map_err(|e| ApiError::new(400, e))?;
    fuel_gate(&app, &headers, &visitor)?;

    // A backend framework answers one HTTP request per run: the harness goes first and reads the request from stdin.
    let harness = harness_for(lang.id);
    let mut run_files = Vec::with_capacity(adapted.files.len() + 1);
    let stdin = match &harness {
        Some(h) => {
            run_files.push(CodeFile { name: h.name.to_string(), content: h.content.clone() });
            let request = body
                .get("request")
                .cloned()
                .unwrap_or_else(|| json!({ "method": "GET", "path": "/", "headers": {}, "body": "" }));
            serde_json::to_string(&request).map_err(ApiError::internal)?
        }
        None => str_of(&body, "stdin").to_string(),
    };
    run_files.extend(adapted.files.iter().cloned());
    let started = now_ms();
    let result = app
        .piston
        .execute(&ExecuteRequest { language: &rt.language, version: &rt.version, files: run_files, stdin })
        .await?;
    charge(&app, &headers, &visitor, &result);
    let tidy = |s: &str| adapted.tidy(s);
    let mut out = Map::new();
    if harness.is_none() {
        if let Some(r) = pick(&result.run, tidy) {
            out.insert("run".into(), r);
        }
        if let Some(c) = pick(&result.compile, tidy) {
            out.insert("compile".into(), c);
        }
    } else {
        // Piston leaves `run` out when compiling failed: the TypeScript threw (a 502) there.
        let stage = result.run.as_ref().ok_or_else(|| ApiError::internal("Piston sent no run stage"))?;
        let (log, response) = split_response(&stage.stdout);
        let mut r = pick(&result.run, tidy).unwrap();
        r["stdout"] = Value::String(log);
        out.insert("run".into(), r);
        if let Some(c) = pick(&result.compile, tidy) {
            out.insert("compile".into(), c);
        }
        out.insert("response".into(), response.unwrap_or(Value::Null));
    }
    out.insert("durationMs".into(), Value::from(now_ms() - started));
    out.insert("version".into(), Value::String(rt.version));
    Ok(json_response(200, &out))
}

/// The bash script that runs a terminal command and reports the folder it ended in.
pub fn terminal_script(folders: &[String], cwd: &str, command: &str) -> String {
    // Folder names only contain letters, digits, dot, dash, underscore and "/" (checked), so quoting them is safe.
    let q = |v: &str| format!("'{v}'");
    let mut dirs: Vec<&str> = Vec::new();
    for d in folders.iter().map(String::as_str).chain((!cwd.is_empty()).then_some(cwd)) {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    let trap = format!(
        r#"trap 'case "$PWD" in "$__rv_base") __rv_rel= ;; "$__rv_base"/*) __rv_rel=${{PWD#"$__rv_base"/}} ;; *) __rv_rel= ;; esac; printf "\n{TERM_MARK}%s" "$__rv_rel"' EXIT"#
    );
    [
        "__rv_base=$PWD".to_string(),
        r#"rm -f -- "$0""#.to_string(),
        trap,
        if dirs.is_empty() { ":".into() } else { format!("mkdir -p {}", dirs.iter().map(|d| q(d)).collect::<Vec<_>>().join(" ")) },
        if cwd.is_empty() { ":".into() } else { format!("cd {}", q(cwd)) },
        command.to_string(),
        String::new(),
    ]
    .join("\n")
}

async fn terminal(State(app): State<AppState>, headers: HeaderMap, visitor: Visitor, body: Body) -> ApiResult {
    let body = checked(body, &TERMINAL_BODY)?;
    let files = files_of(&body);
    let folders = strings_of(&body, "folders");
    let cwd = str_of(&body, "cwd").to_string();
    let command = str_of(&body, "command");
    if let Some(e) = check_code(&app.config, "bash", &files) {
        return Err(ApiError::new(400, e));
    }
    let framework = body.get("language").and_then(Value::as_str).and_then(by_id);
    let runtime = match framework {
        Some(f) if f.kind == Some(Kind::Server) => f.runtime,
        _ => "bash",
    };
    let Some(rt) = installed(&app).await?.into_iter().find(|r| r.language == runtime) else {
        return Err(ApiError::new(
            400,
            if runtime == "bash" {
                "The terminal needs Bash, which is not installed on this server. Run ./scripts/languages.sh bash".to_string()
            } else {
                format!("{} is not installed on this server.", framework.map(|f| f.name).unwrap_or_default())
            },
        ));
    };
    fuel_gate(&app, &headers, &visitor)?;

    let script = terminal_script(&folders, &cwd, command);
    let mut run_files = vec![CodeFile { name: "__rv_terminal.sh".into(), content: script }];
    run_files.extend(files);
    let started = now_ms();
    let result = app
        .piston
        .execute(&ExecuteRequest { language: &rt.language, version: &rt.version, files: run_files, stdin: String::new() })
        .await?;
    charge(&app, &headers, &visitor, &result);
    let stage = result.run.as_ref().ok_or_else(|| ApiError::internal("Piston sent no run stage"))?;
    Ok(json_response(200, &terminal_output(stage, &cwd, now_ms() - started)))
}

/// The /api/terminal answer from the run stage: the output without the marker, and the folder it ended in.
pub fn terminal_output(stage: &Stage, cwd: &str, duration_ms: i64) -> Value {
    static TIDY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:\./)?__rv_terminal\.sh: (?:line \d+: )?").unwrap());
    let tidy = |v: &str| TIDY.replace_all(v, "").into_owned();
    let out = &stage.stdout;
    let at = out.rfind(TERM_MARK);
    let next_cwd = match at {
        Some(i) => out[i + TERM_MARK.len()..].trim().to_string(),
        None => cwd.to_string(),
    };
    let before = match at {
        Some(i) => &out[..i],
        None => out.as_str(),
    };
    let stdout = tidy(before.strip_suffix('\n').unwrap_or(before));
    let cwd = if next_cwd.is_empty() || PATH_RE.is_match(&next_cwd) { next_cwd } else { cwd.to_string() };
    json!({
        "stdout": stdout,
        "stderr": tidy(&stage.stderr),
        "code": stage.code,
        "signal": stage.signal,
        "cwd": cwd,
        "durationMs": duration_ms,
    })
}

async fn create_snippet(State(app): State<AppState>, body: Body) -> ApiResult {
    let body = checked(body, &SHARE_BODY)?;
    let language = str_of(&body, "language").to_string();
    let files = files_of(&body);
    if let Some(e) = check_code(&app.config, &language, &files) {
        return Err(ApiError::new(400, e));
    }
    let ttl = EXPIRY.iter().find(|(k, _)| *k == str_of(&body, "expiresIn")).map(|(_, v)| *v).unwrap_or(7 * DAY_MS);
    let snippet = Snippet { language, files, folders: strings_of(&body, "folders"), stdin: str_of(&body, "stdin").to_string() };
    let saved = app.store.save(&snippet, ttl, LinkKind::Snippet)?;
    Ok(json_response(201, &saved))
}

async fn get_snippet(State(app): State<AppState>, Path(id): Path<String>) -> ApiResult {
    let snippet = if LINK_ID.is_match(&id) { app.store.get(&id)? } else { None };
    let Some(s) = snippet else {
        return Ok(message(404, "This link has expired or never existed."));
    };
    // A project workspace's files live on disk: the editor loads them from /api/workspaces/<id>.
    if s.kind == "workspace" {
        return Ok(ok(json!({
            "kind": "workspace", "language": s.language, "files": [], "folders": [], "stdin": "", "expiresAt": s.expires_at,
        })));
    }
    Ok(json_response(200, &s))
}

async fn delete_snippet(State(app): State<AppState>, Path(id): Path<String>, headers: HeaderMap, _body: Body) -> ApiResult {
    let token = headers.get("x-delete-token").and_then(|v| v.to_str().ok());
    let valid = LINK_ID.is_match(&id) && token.is_some();
    // Deleting a workspace's link deletes the workspace: its container, network and files.
    if valid && app.store.get(&id)?.is_some_and(|s| s.kind == "workspace") && app.store.check_token(&id, token) {
        if let Err(e) = workspace::runtime::destroy(&app, &id).await {
            tracing::error!("{e}"); // the reaper finishes a failed delete
        }
        return Ok(no_content());
    }
    let deleted = valid && app.store.delete(&id, token.unwrap_or_default())?;
    if !deleted {
        return Ok(message(404, "This link was not found, or you cannot delete it."));
    }
    Ok(no_content())
}

/// The core routes of server.ts, with their rate limits.
pub fn core_router(app: &AppState) -> Router<AppState> {
    let runs = app.config.runs_per_minute;
    Router::new()
        .route("/api/auth/me", get(auth_me))
        .route("/api/auth/login", post(auth_login).route_layer(rate_limit(10.0, MINUTE)))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/health", get(health))
        .route("/api/version", get(version))
        .route("/api/languages", get(languages))
        .route("/api/run", post(run_code).route_layer(rate_limit(runs, MINUTE)))
        .route("/api/terminal", post(terminal).route_layer(rate_limit(runs, MINUTE)))
        .route("/api/snippets", post(create_snippet).route_layer(rate_limit(app.config.shares_per_hour, HOUR)))
        .route("/api/snippets/{id}", get(get_snippet).delete(delete_snippet))
}

// ---- Hooks ----

/// With sign-in on, everything except the health check, the version and the auth routes needs a session.
async fn auth_hook(State(app): State<AppState>, req: Request, next: Next) -> Response {
    let enabled = match app.auth.is_enabled() {
        Ok(e) => e,
        Err(e) => return ApiError::internal(format!("{e:#}")).into_response(),
    };
    if enabled {
        let path = req.uri().path();
        let open = !path.starts_with("/api/") || path == "/api/health" || path == "/api/version" || path.starts_with("/api/auth/");
        if !open {
            match app.auth.valid_session(cookie_header(req.headers())) {
                Ok(true) => {}
                Ok(false) => return message(401, "Sign in to continue."),
                Err(e) => return ApiError::internal(format!("{e:#}")).into_response(),
            }
        }
    }
    next.run(req).await
}

/// Cross-site request forgery: a state-changing request must come from Runverse's own pages.
pub fn csrf_ok(app_origin: Option<&str>, method: &Method, path_and_query: &str, headers: &HeaderMap) -> bool {
    if method == Method::GET || method == Method::HEAD || method == Method::OPTIONS || !path_and_query.starts_with("/api/") {
        return true;
    }
    let signed_in = cookie_header(headers).is_some_and(|c| ACCOUNT_COOKIE.is_match(c));
    match headers.get(header::ORIGIN) {
        Some(origin) => {
            let origin = String::from_utf8_lossy(origin.as_bytes()).into_owned();
            match app_origin {
                Some(app) => origin_of(&origin).as_deref() == Some(app),
                None => {
                    let host = headers.get(header::HOST).map(|h| String::from_utf8_lossy(h.as_bytes()).into_owned());
                    match (url::Url::parse(&origin), host) {
                        (Ok(u), Some(host)) if !host.is_empty() => {
                            let h = match (u.host_str(), u.port()) {
                                (Some(h), Some(p)) => format!("{h}:{p}"),
                                (Some(h), None) => h.to_string(),
                                _ => String::new(),
                            };
                            h == host
                        }
                        _ => false,
                    }
                }
            }
        }
        None => !signed_in,
    }
}

async fn csrf_hook(State(app): State<AppState>, req: Request, next: Next) -> Response {
    let pq = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
    if !csrf_ok(app.config.app_origin.as_deref(), req.method(), pq, req.headers()) {
        return message(403, "This request did not come from Runverse.");
    }
    next.run(req).await
}

/// Fastify's 404 for an unknown route or method.
async fn not_found(req: Request) -> Response {
    let url = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
    json_response(404, &json!({ "message": format!("Route {}:{url} not found", req.method()), "error": "Not Found", "statusCode": 404 }))
}

/// Node emits every request with `Upgrade` + `Connection: upgrade` as an 'upgrade' event, which server.ts
/// handed to the workspace terminal and preview sockets, before any route or hook.
async fn upgrade_dispatch(State(app): State<AppState>, req: Request, next: Next) -> Response {
    let wants_upgrade = req.headers().contains_key(header::UPGRADE)
        && req
            .headers()
            .get_all(header::CONNECTION)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .any(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade")));
    if wants_upgrade {
        return workspace::workspace_upgrade(app, req).await;
    }
    next.run(req).await
}

fn panic_response(_: Box<dyn std::any::Any + Send + 'static>) -> Response {
    tracing::error!("a handler panicked");
    json_response(502, &json!({ "message": INTERNAL_MESSAGE }))
}

/// The whole API: every group's routes behind the global hooks, in the order server.ts registered them.
/// Layers, outermost first: upgrade dispatch, panic guard, limits, sign-in, CSRF, the database guard, then
/// the routes (with their own rate limits) and the 404 fallback.
pub fn build_router(app: &AppState) -> Router {
    Router::new()
        .merge(core_router(app))
        .merge(limits::router(app))
        .merge(workspace::router(app))
        .merge(db::router(app))
        .merge(fuel::router(app))
        .fallback(not_found)
        .method_not_allowed_fallback(not_found)
        .layer(DefaultBodyLimit::max(app.config.body_limit))
        .layer(from_fn_with_state(app.clone(), workspace::guard_database_routes))
        .layer(from_fn_with_state(app.clone(), csrf_hook))
        .layer(from_fn_with_state(app.clone(), auth_hook))
        .layer(from_fn_with_state(app.clone(), limits::middleware))
        .layer(CatchPanicLayer::custom(panic_response))
        .layer(from_fn_with_state(app.clone(), upgrade_dispatch))
        .layer(tower_http::trace::TraceLayer::new_for_http())
        .with_state(app.clone())
}

fn purge(app: &AppState) {
    match app.store.purge_expired() {
        Ok(0) => {}
        Ok(n) => tracing::info!("deleted {n} expired snippets"),
        Err(e) => tracing::error!("{e:#}"),
    }
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}

/// Starts everything and serves until SIGTERM/SIGINT (server.ts's top level).
pub async fn run(config: Config) -> anyhow::Result<()> {
    let port = config.port;
    let app = AppState::new(config)?;
    app.auth.init()?;
    limits::init(&app).await;
    let router = build_router(&app);

    if WS.enabled {
        let a = app.clone();
        tokio::spawn(async move {
            if let Err(e) = db::reconnect_running(&a).await {
                tracing::warn!("could not rejoin database networks: {e:#}");
            }
        });
    }
    // Expired links already can't be opened; this just frees the space.
    purge(&app);
    let weak = app.downgrade();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_millis(HOUR_MS as u64));
        every.tick().await;
        loop {
            every.tick().await;
            let Some(app) = weak.upgrade() else { break };
            purge(&app);
        }
    });

    fuel::init(&app);
    workspace::runtime::init_workspaces(&app).await?;

    // With workspaces on, listen only on the API's own network: workspace networks must not reach the API.
    let host = workspace::runtime::bind_address().await;
    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    tracing::info!("Server listening at http://{}", listener.local_addr()?);
    if WS.enabled {
        workspace::preview::start_preview_server(&app, host.clone(), WS.preview_port as u16);
    }
    axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(shutdown())
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests;
