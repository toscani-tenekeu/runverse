//! Port of api/src/fuel/index.ts: hosted plans under /api/account and /api/fuel (KmerHosting sign-in, the
//! account page, plans, top-ups, metering and the limits each plan gives). When they are off (the
//! default), no route is registered, no table is made and `app.hosted()` keeps the self-hosted defaults.
//!
//! The work lives in [`Fuel`] (one per install, made at init and kept in [`State`]): it is the `Hosted`
//! implementation the rest of the API asks, and the routes' handlers call it. Tests build one with fakes
//! for Docker, KmerHosting and the workspace runtime ([`Deps`]).

pub mod config;
pub mod kmerhosting;
pub mod layout;
pub mod ledger;
pub mod meter;
pub mod page;
pub mod plans;
pub mod session;
pub mod topup;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::Router;
use axum::extract::{FromRequestParts, Path, RawQuery};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures::future::BoxFuture;
use hmac::{Hmac, KeyInit, Mac};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use self::config::FuelConfig;
use self::kmerhosting::{KhUser, KmerHosting, KmerHostingApi};
use self::ledger::{Ledger, MILLI};
use self::meter::{ContainerReading, HostNet, Meter, MeterSource};
use self::page::{View, ViewProject, day, dollars, group, page};
use self::plans::{DEFAULT_SIZE, PlanId, Tier, Usage, effective_size, fuel_milli, is_paid, next_utc_midnight, plan, rank, size_by_id, sizes_for, utc_day};
use self::session::{Cookies, LOGIN, SESSION, SESSION_S};
use self::topup::{OrderSpec, Topups, Unavailable};
use crate::body::{BodyError, Parsed, Parsers, parse_body};
use crate::config::{Config, now_ms, origin_of};
use crate::error::{ApiError, json_response};
use crate::hosted::{AccountLimits, DbSpec, FuelEmpty, Hosted, ProjectSpec, Req};
use crate::limits::identity::Visitor;
use crate::ratelimit::{Hit, MINUTE, Responder, rate_limit_with};
use crate::state::{AppState, WeakAppState};
use crate::store::Store;
use crate::util::{base64url, hex, random_base64url};

/// Piston's memory limit per run (MEMORY_LIMIT_BYTES in docker-compose.yml): reserved while a run lasts.
pub const RUN_MEMORY_MB: f64 = 512.0;
/// A project needs at least this much fuel to start (so it does not stop again within a minute).
pub const START_MIN_MILLI: i64 = ledger::MILLI;
pub const SWEEP_MS: u64 = 2 * 60_000;
pub const PLAN_SWEEP_MS: u64 = 10 * 60_000;

const DAY_MS: i64 = 86_400_000;
const FAILED: &str = "Something went wrong with your Runverse account. Nothing was charged.";
const NOT_FROM_US: &str = "This request did not come from Runverse.";

/// KmerHosting's origin, where the pages' forms may be redirected to (the CSP's form-action).
static FORM_TARGET: OnceLock<String> = OnceLock::new();

/// The fuel group's state: `None` fields while hosted plans are off.
pub struct State {
    pub config: Option<config::FuelConfig>,
    pub ledger: Option<ledger::Ledger>,
    /// The hosted plans, once made (at init, or by the first request that needs them).
    pub service: OnceLock<Arc<Fuel>>,
}

impl State {
    /// Reads FUEL_* (logging "hosted plans stay off: ..." on a bad setting) and opens the ledger when on.
    pub fn new(_config: &Config, store: &Store) -> anyhow::Result<Self> {
        let fuel = match config::from_env() {
            Ok(c) => c,
            Err(e) => {
                tracing::error!("hosted plans stay off: {e}");
                None
            }
        };
        let ledger = match &fuel {
            Some(_) => Some(ledger::Ledger::open(store)?),
            None => None,
        };
        Ok(State { config: fuel, ledger, service: OnceLock::new() })
    }

    pub fn enabled(&self) -> bool {
        self.config.is_some()
    }
}

// ---- Responses ----

fn wants_html(headers: &HeaderMap) -> bool {
    headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()).is_some_and(|a| a.contains("text/html"))
}

/// A page with the headers every account page gets.
fn html_page(view: &View, status: u16, form_target: &str) -> Response {
    let mut res = (StatusCode::from_u16(status).unwrap_or(StatusCode::OK), page(view)).into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    // A CDN must not rewrite the page: the policy would block what it adds.
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store, no-transform"));
    h.insert("referrer-policy", HeaderValue::from_static("same-origin"));
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    if let Ok(v) = HeaderValue::from_str(&layout::csp(form_target)) {
        h.insert("content-security-policy", v);
    }
    res
}

fn redirect(location: &str, status: u16) -> Response {
    let mut res = StatusCode::from_u16(status).unwrap_or(StatusCode::FOUND).into_response();
    if let Ok(v) = HeaderValue::from_str(location) {
        res.headers_mut().insert(header::LOCATION, v);
    }
    res
}

fn with_cookies(mut res: Response, cookies: &[String]) -> Response {
    for c in cookies {
        if let Ok(v) = HeaderValue::from_str(c) {
            res.headers_mut().append(header::SET_COOKIE, v);
        }
    }
    res
}

/// A refusal or an error: a page for someone's browser, JSON for the editor and other programs.
pub fn refuse(headers: &HeaderMap, status: StatusCode, message: &str) -> Response {
    if wants_html(headers) {
        let target = FORM_TARGET.get().map(String::as_str).unwrap_or("https://dash.kmerhosting.com");
        return html_page(&View { message: Some(message.to_string()), ..Default::default() }, status.as_u16(), target);
    }
    json_response(status.as_u16(), &json!({ "message": message }))
}

/// 429 in the fuel scope: through the scope's error handler (HTML for browsers, the usual JSON otherwise).
fn limited() -> Responder {
    Arc::new(|headers: &HeaderMap, hit: &Hit| {
        if wants_html(headers) {
            refuse(headers, StatusCode::TOO_MANY_REQUESTS, hit.body()["message"].as_str().unwrap_or(""))
        } else {
            json_response(429, &hit.body())
        }
    })
}

/// `limit(max)`: max requests per minute per address.
fn limit(max: f64) -> crate::ratelimit::RateLimitLayer {
    rate_limit_with(max, MINUTE, limited())
}

/// A query parameter given exactly once (Fastify makes an array of a repeated one, which every check here refuses).
fn query_one(raw: Option<&str>, key: &str) -> Option<String> {
    let mut found = Vec::new();
    for (k, v) in url::form_urlencoded::parse(raw?.as_bytes()) {
        if k == key {
            found.push(v.into_owned());
        }
    }
    if found.len() == 1 { found.pop() } else { None }
}

/// A string field of a parsed body (`req.body?.name`).
fn field(body: &Parsed, name: &str) -> Option<String> {
    let v = match body {
        Parsed::Json(Value::Object(m)) | Parsed::Form(m) => m.get(name),
        _ => None,
    };
    v.and_then(Value::as_str).map(str::to_string)
}

// ---- Who pays ----

pub type StopFn = Arc<dyn Fn(String) -> BoxFuture<'static, anyhow::Result<()>> + Send + Sync>;
pub type CreatorKey = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// What `registerFuel` took as `deps`: replacements for Docker, the workspace runtime, the limits store and
/// KmerHosting. Missing ones are the real thing.
#[derive(Default)]
pub struct Deps {
    pub source: Option<Box<dyn MeterSource>>,
    /// Stops a project (workspace runtime).
    pub stop: Option<StopFn>,
    /// Who created an anonymous project: its address key (limits store).
    pub creator_key: Option<CreatorKey>,
    pub kmerhosting: Option<Arc<dyn KmerHostingApi>>,
}

#[derive(Clone)]
struct Payer {
    ledger: Ledger,
    secret: String,
    creator_key: CreatorKey,
}

impl Payer {
    /// The anonymous demo's allowance belongs to an address (IPv6: its /64), kept only as a keyed hash.
    fn anon_id(&self, ip_key: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).expect("hmac key");
        mac.update(format!("anon:{ip_key}").as_bytes());
        format!("ip:{}", &hex(&mac.finalize().into_bytes())[..24])
    }

    /// A project is paid by the account that owns it, or (anonymous demo) by the address that created it.
    fn of_ws(&self, ws: &str) -> anyhow::Result<Option<String>> {
        if let Some(p) = self.ledger.project(ws)? {
            return Ok(Some(p.account));
        }
        Ok((self.creator_key)(ws).map(|k| self.anon_id(&k)))
    }
}

#[derive(Serialize, Deserialize)]
struct LoginState {
    state: String,
    verifier: String,
    #[serde(default)]
    next: Option<String>,
}

/// A project of a signed-in account with its share link.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectLink {
    id: String,
    template: String,
    size: String,
    expires_at: i64,
    token: Option<String>,
}

/// The hosted plans of this install.
pub struct Fuel {
    config: FuelConfig,
    ledger: Ledger,
    store: Store,
    jar: Cookies,
    origin: String,
    redirect_uri: String,
    form_target: String,
    body_limit: usize,
    api: Arc<dyn KmerHostingApi>,
    orders: Topups,
    payer: Payer,
    meter: Meter,
    stop: StopFn,
    stopped_for: Mutex<HashMap<String, String>>,
}

impl Fuel {
    /// `routes(...)`'s setup. `deps` must hold a meter source, a stop function and a creator lookup.
    pub fn new(config: FuelConfig, ledger: Ledger, store: Store, body_limit: usize, deps: Deps) -> anyhow::Result<Fuel> {
        let (Some(source), Some(stop), Some(creator_key)) = (deps.source, deps.stop, deps.creator_key) else {
            anyhow::bail!("the fuel meter needs a source, a stop function and a creator lookup");
        };
        let api: Arc<dyn KmerHostingApi> = match deps.kmerhosting {
            Some(api) => api,
            None => Arc::new(KmerHosting::new(config.clone(), KmerHosting::client()?)),
        };
        let secret = ledger.secret()?;
        let origin = origin_of(&config.public_url).unwrap_or_default();
        let form_target = origin_of(&config.authorize_url).unwrap_or_default();
        let _ = FORM_TARGET.set(form_target.clone());
        let payer = Payer { ledger: ledger.clone(), secret: secret.clone(), creator_key };
        let meter_payer = payer.clone();
        let account_of: meter::AccountOf = Box::new(move |ws| match meter_payer.of_ws(ws) {
            Ok(p) => p,
            Err(e) => {
                tracing::error!("{e:#}");
                None
            }
        });
        Ok(Fuel {
            jar: Cookies::new(secret, config.public_url.starts_with("https:")),
            redirect_uri: format!("{}/api/fuel/callback", config.public_url),
            orders: Topups::new(config.clone(), ledger.clone(), api.clone()),
            meter: Meter::new(ledger.clone(), source, account_of, config.meter_ms),
            origin,
            form_target,
            body_limit,
            api,
            payer,
            stop,
            stopped_for: Mutex::new(HashMap::new()),
            store,
            ledger,
            config,
        })
    }

    pub fn ledger(&self) -> &Ledger {
        &self.ledger
    }

    fn user(&self, headers: &HeaderMap) -> Option<KhUser> {
        self.jar.get(SESSION, headers.get(header::COOKIE).and_then(|v| v.to_str().ok()))
    }

    fn payer_of_req(&self, headers: &HeaderMap, visitor: &Visitor) -> anyhow::Result<String> {
        let now = now_ms();
        if let Some(u) = self.user(headers) {
            self.ledger.ensure_account(&u.id, &u.email, now)?;
            return Ok(u.id);
        }
        let id = self.payer.anon_id(&visitor.key);
        self.ledger.ensure_account(&id, "", now)?;
        Ok(id)
    }

    fn plan_of(&self, account: &str) -> anyhow::Result<Tier> {
        Ok(self.ledger.account(account, now_ms())?.map_or(Tier::R1, |a| a.plan))
    }

    fn empty_message(&self, account: &str) -> anyhow::Result<String> {
        let a = self.ledger.account(account, now_ms())?;
        let (anon, r1, r2) = (plan(Tier::Anon), plan(Tier::R1), plan(Tier::R2));
        Ok(match a {
            None => format!(
                "The anonymous demo's {} Compute Fuel for today are used up (they refill at 00:00 UTC). Sign in with KmerHosting to get Runverse 1: {} Compute Fuel per day, free. Your files are kept.",
                anon.allowance, r1.allowance
            ),
            Some(a) if a.plan == Tier::Anon => format!(
                "The anonymous demo's {} Compute Fuel for today are used up (they refill at 00:00 UTC). Sign in with KmerHosting to get Runverse 1: {} Compute Fuel per day, free. Your files are kept.",
                anon.allowance, r1.allowance
            ),
            Some(a) if a.plan == Tier::R1 => format!(
                "Your {} Compute Fuel for today are used up. They refill at 00:00 UTC, or move to Runverse 2 for {} per month. Your files are kept.",
                r1.allowance,
                group(r2.allowance as i64)
            ),
            Some(a) if a.period_end.is_some_and(|end| now_ms() >= end) => format!(
                "Your {} month ended on {}. Renew it on your account page to get this month's {} Compute Fuel. Your files are kept.",
                plan(a.plan).name,
                day(a.period_end.unwrap_or(0)),
                group(plan(a.plan).allowance as i64)
            ),
            Some(_) => format!(
                "Your Compute Fuel is used up. Buy a top-up ({} for {}) or move to a bigger plan on your account page. Your files are kept.",
                dollars(self.config.price_micros as i64),
                group(self.config.fuel as i64)
            ),
        })
    }

    // ---- Timers ----

    /// One metering pass; the projects of accounts whose tank is now empty are stopped.
    pub async fn meter_tick(&self) -> anyhow::Result<()> {
        let tick = self.meter.tick(now_ms()).await?;
        if tick.empty.is_empty() {
            return Ok(());
        }
        let now = now_ms();
        for ws in self.meter.source.running().await {
            let Some(payer) = self.payer.of_ws(&ws)? else { continue };
            if !tick.empty.contains(&payer) {
                continue;
            }
            let message = self.empty_message(&payer)?;
            self.stopped_for.lock().unwrap_or_else(|e| e.into_inner()).insert(ws.clone(), message);
            tracing::info!("workspace {ws}: fuel tank empty, stopping");
            if let Err(e) = (self.stop)(ws).await {
                tracing::error!("{e:#}");
            }
        }
        for a in &tick.empty {
            self.ledger.mark_empty(a, Some(now))?;
        }
        Ok(())
    }

    /// Renewals that came due, downgrades at the end of a month, the end of a grace period; old data.
    pub fn plan_sweep(&self) -> anyhow::Result<()> {
        for id in self.ledger.paid_accounts()? {
            self.ledger.sync(&id, now_ms())?;
        }
        self.ledger.purge_anon(now_ms())?;
        self.ledger.forget_projects()?;
        Ok(())
    }

    /// Payments approved while nobody was looking at the page.
    pub async fn order_sweep(&self) -> anyhow::Result<()> {
        self.orders.sweep().await
    }

    // ---- Pages ----

    fn html(&self, view: &View, status: u16) -> Response {
        html_page(view, status, &self.form_target)
    }

    fn refuse(&self, headers: &HeaderMap, status: u16, message: &str) -> Response {
        if wants_html(headers) {
            return self.html(&View { message: Some(message.to_string()), ..Default::default() }, status);
        }
        json_response(status, &json!({ "message": message }))
    }

    /// The scope's error handler for errors of ours (500).
    fn failed(&self, headers: &HeaderMap, e: anyhow::Error) -> Response {
        tracing::error!("{e:#}");
        self.refuse(headers, 500, FAILED)
    }

    /// A body Fastify could not parse: the scope's handler gives browsers a page; for others it passes the
    /// error on to the root handler, which answers 502.
    fn body_error(&self, headers: &HeaderMap, e: BodyError) -> Response {
        if wants_html(headers) { self.refuse(headers, e.status, &e.message) } else { e.into_response() }
    }

    fn projects_of(&self, account: &str) -> anyhow::Result<Vec<ProjectLink>> {
        let mut out = Vec::new();
        for p in self.ledger.projects(account)? {
            let link = self.store.with_conn(|c| {
                c.query_row(
                    "SELECT expires_at, delete_token FROM snippets WHERE id = ? AND expires_at > ?",
                    params![p.ws, now_ms()],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
                )
                .optional()
            })?;
            if let Some((expires_at, token)) = link {
                out.push(ProjectLink { id: p.ws, template: p.template, size: p.size, expires_at, token });
            }
        }
        Ok(out)
    }

    fn view(&self, headers: &HeaderMap, visitor: &Visitor, message: Option<String>, confirm: Option<PlanId>) -> anyhow::Result<View> {
        let now = now_ms();
        let u = self.user(headers);
        let payer = self.payer_of_req(headers, visitor)?;
        let a = self.ledger.account(&payer, now)?.ok_or_else(|| anyhow::anyhow!("fuel account {payer} is gone"))?;
        let b = self.ledger.balances(&payer, now)?;
        let period = self.ledger.period(&payer, now)?.ok_or_else(|| anyhow::anyhow!("fuel account {payer} is gone"))?;
        let signed = u.is_some();
        let size_plan = a.plan.plan().unwrap_or(PlanId::R1);
        let projects = match &u {
            Some(u) => self
                .projects_of(&u.id)?
                .into_iter()
                .map(|p| ViewProject {
                    size: effective_size(size_plan, Some(&p.size)).id.to_string(),
                    id: p.id,
                    template: p.template,
                    expires_at: p.expires_at,
                })
                .collect(),
            None => Vec::new(),
        };
        Ok(View {
            allowance: Some(period.amount * MILLI),
            refill_at: if matches!(a.plan, Tier::Anon | Tier::R1) { Some(next_utc_midnight(now)) } else { a.period_end },
            renewable: Some(self.ledger.renewable(&a, now)),
            topup: Some((self.config.price_micros as i64, self.config.fuel as i64)),
            usage: if signed { self.ledger.usage(&payer, &utc_day(now - 6 * DAY_MS))? } else { Vec::new() },
            orders: match &u {
                Some(u) => self.ledger.orders(&u.id)?,
                None => Vec::new(),
            },
            projects,
            sizes: a.plan.plan().map(sizes_for).unwrap_or_default(),
            message,
            confirm,
            user: u,
            account: Some(a),
            balance: Some(b),
        })
    }

    async fn pay(&self, headers: &HeaderMap, visitor: &Visitor, account: &str, spec: OrderSpec) -> anyhow::Result<Response> {
        match self.orders.start(account, spec).await {
            Ok(to) => Ok(redirect(&to, 303)),
            Err(e) => match e.downcast::<Unavailable>() {
                Ok(u) => Ok(self.html(&self.view(headers, visitor, Some(u.0), None)?, 409)),
                Err(e) => Err(e),
            },
        }
    }

    /// Project previews share the parent domain, so SameSite is not enough: a form must come from this site.
    fn same_origin(&self, headers: &HeaderMap) -> bool {
        headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) == Some(self.origin.as_str())
    }

    // ---- Routes ----

    async fn account_page(&self, headers: &HeaderMap, visitor: &Visitor, query: Option<&str>) -> anyhow::Result<Response> {
        let u = self.user(headers);
        let wanted = query_one(query, "plan").as_deref().and_then(PlanId::parse);
        if let (Some(w), None) = (wanted, &u) {
            let next = page::uri_component(&format!("/api/account?plan={}", w.as_str()));
            return Ok(redirect(&format!("/api/fuel/login?next={next}"), 302));
        }
        // Back from KmerHosting, or just looking: ask about this account's unfinished orders.
        if let Some(u) = &u {
            self.orders.settle(&u.id).await?;
        }
        let note = query_one(query, "note").and_then(|n| match n.as_str() {
            "next" => Some("Saved. The change applies at the end of your current month."),
            "stay" => Some("Saved. Your plan renews as it is."),
            "size" => Some("Saved. The new size applies the next time the project starts."),
            "signin" => Some("Sign in with KmerHosting first."),
            _ => None,
        });
        Ok(self.html(&self.view(headers, visitor, note.map(str::to_string), wanted)?, 200))
    }

    fn me(&self, headers: &HeaderMap, visitor: &Visitor) -> anyhow::Result<Response> {
        let v = self.view(headers, visitor, None, None)?;
        let a = v.account.as_ref().ok_or_else(|| anyhow::anyhow!("no account"))?;
        let b = v.balance.unwrap_or_default();
        let milli = |n: i64| n as f64 / MILLI as f64;
        Ok(json_response(
            200,
            &json!({
                "enabled": true,
                "signedIn": v.user.is_some(),
                "email": v.user.as_ref().map(|u| u.email.clone()),
                "plan": { "id": a.plan.as_str(), "name": plan(a.plan).name },
                "fuel": { "total": milli(b.total), "allowance": milli(b.allowance), "bought": milli(b.bought), "period": milli(v.allowance.unwrap_or(0)) },
                "refillAt": v.refill_at,
                "periodEnd": a.period_end,
                "renewDue": v.renewable == Some(true),
                "accountUrl": "/api/account",
            }),
        ))
    }

    fn projects(&self, headers: &HeaderMap) -> anyhow::Result<Response> {
        let Some(u) = self.user(headers) else {
            return Ok(json_response(401, &json!({ "message": "Sign in with KmerHosting to see your projects." })));
        };
        Ok(json_response(200, &json!({ "projects": self.projects_of(&u.id)? })))
    }

    fn login(&self, query: Option<&str>) -> anyhow::Result<Response> {
        static NEXT: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new(r"^/(api/account|editor|s/)[A-Za-z0-9/?=&_.-]*$").unwrap());
        let state = random_base64url(18);
        let verifier = random_base64url(48);
        // Only back to a Runverse page: never to another site.
        let next = query_one(query, "next").filter(|n| NEXT.is_match(n)).unwrap_or_else(|| "/api/account".into());
        let mut to = url::Url::parse(&self.config.authorize_url)?;
        to.set_query(None);
        to.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.config.client_id)
            .append_pair("redirect_uri", &self.redirect_uri)
            .append_pair("scope", "account:read")
            .append_pair("state", &state)
            .append_pair("code_challenge", &base64url(&Sha256::digest(verifier.as_bytes())))
            .append_pair("code_challenge_method", "S256");
        let cookie = self.jar.set(LOGIN, &LoginState { state, verifier, next: Some(next) }, 600);
        Ok(with_cookies(redirect(to.as_str(), 302), &[cookie]))
    }

    async fn callback(&self, headers: &HeaderMap, visitor: &Visitor, query: Option<&str>) -> anyhow::Result<Response> {
        let login: Option<LoginState> = self.jar.get(LOGIN, headers.get(header::COOKIE).and_then(|v| v.to_str().ok()));
        let code = query_one(query, "code");
        let state = query_one(query, "state");
        let clear = self.jar.clear(LOGIN);
        let (Some(login), Some(code)) = (login.filter(|l| state.as_deref() == Some(l.state.as_str())), code) else {
            let view = self.view(headers, visitor, Some("Sign-in was cancelled or took too long. Try again.".into()), None)?;
            return Ok(with_cookies(self.html(&view, 400), &[clear]));
        };
        match self.api.account(&code, &login.verifier, &self.redirect_uri).await {
            Ok(account) => {
                self.ledger.ensure_account(&account.id, &account.email, now_ms())?;
                let session = self.jar.set(SESSION, &account, SESSION_S);
                let to = login.next.filter(|n| !n.is_empty()).unwrap_or_else(|| "/api/account".into());
                Ok(with_cookies(redirect(&to, 303), &[clear, session]))
            }
            Err(e) => {
                tracing::warn!("account sign-in: {}", e.message);
                let view = self.view(headers, visitor, Some("KmerHosting could not sign you in. Try again.".into()), None)?;
                Ok(with_cookies(self.html(&view, 502), &[clear]))
            }
        }
    }

    fn back(note: Option<&str>) -> Response {
        match note {
            Some(n) => redirect(&format!("/api/account?note={n}"), 303),
            None => redirect("/api/account", 303),
        }
    }

    async fn buy_topup(&self, headers: &HeaderMap, visitor: &Visitor) -> anyhow::Result<Response> {
        let Some(u) = self.user(headers) else { return Ok(Self::back(Some("signin"))) };
        let a = self.ledger.ensure_account(&u.id, &u.email, now_ms())?;
        if !plan(a.plan).topups {
            let view = self.view(headers, visitor, Some("Top-ups come with Runverse 2 and Runverse 3. Choose one of them first.".into()), None)?;
            return Ok(self.html(&view, 403));
        }
        let spec = OrderSpec {
            kind: ledger::OrderKind::Topup,
            price_micros: self.config.price_micros as i64,
            fuel: self.config.fuel as i64,
            plan: None,
            purpose: None,
            for_period: None,
        };
        self.pay(headers, visitor, &u.id, spec).await
    }

    fn already_paid(&self, a: &ledger::Account) -> Option<String> {
        a.prepaid_plan.map(|p| {
            format!(
                "Your next month of {} is already paid. You can change plans after {}.",
                plan(p).name,
                day(a.period_end.unwrap_or(0))
            )
        })
    }

    async fn choose_plan(&self, headers: &HeaderMap, visitor: &Visitor, body: &Parsed) -> anyhow::Result<Response> {
        let Some(u) = self.user(headers) else { return Ok(Self::back(Some("signin"))) };
        let Some(target) = field(body, "plan").as_deref().and_then(PlanId::parse) else {
            let view = self.view(headers, visitor, Some("Pick Runverse 1, Runverse 2 or Runverse 3.".into()), None)?;
            return Ok(self.html(&view, 400));
        };
        let now = now_ms();
        let a = self.ledger.ensure_account(&u.id, &u.email, now)?;
        let current = a.plan;
        if Tier::from(target) == current {
            if is_paid(current) {
                self.ledger.set_next_plan(&u.id, None, now)?;
                return Ok(Self::back(Some("stay")));
            }
            return Ok(Self::back(None));
        }
        if target == PlanId::R1 {
            self.ledger.set_next_plan(&u.id, Some(PlanId::R1), now)?;
            return Ok(Self::back(Some("next")));
        }
        let in_grace = a.period_end.is_some_and(|end| now >= end);
        if is_paid(current) && rank(target) < rank(current) && !in_grace {
            if let Some(msg) = self.already_paid(&a) {
                return Ok(self.html(&self.view(headers, visitor, Some(msg), None)?, 409));
            }
            self.ledger.set_next_plan(&u.id, Some(target), now)?;
            return Ok(Self::back(Some("next")));
        }
        // A new paid plan, or an upgrade: paid now, a month from the moment it is paid.
        if let Some(msg) = self.already_paid(&a) {
            return Ok(self.html(&self.view(headers, visitor, Some(msg), None)?, 409));
        }
        let spec = OrderSpec {
            kind: ledger::OrderKind::Plan,
            price_micros: plan(target).price_micros as i64,
            fuel: 0,
            plan: Some(target),
            purpose: Some(ledger::OrderPurpose::Start),
            for_period: None,
        };
        self.pay(headers, visitor, &u.id, spec).await
    }

    async fn renew(&self, headers: &HeaderMap, visitor: &Visitor) -> anyhow::Result<Response> {
        let Some(u) = self.user(headers) else { return Ok(Self::back(Some("signin"))) };
        let now = now_ms();
        let a = self.ledger.ensure_account(&u.id, &u.email, now)?;
        if !self.ledger.renewable(&a, now) {
            let view = self.view(
                headers,
                visitor,
                Some("There is nothing to renew right now. Renewal opens 7 days before your month ends.".into()),
                None,
            )?;
            return Ok(self.html(&view, 409));
        }
        let target = match a.next_plan {
            Some(n) if is_paid(n) => n,
            _ => a.plan.plan().unwrap_or(PlanId::R1),
        };
        let spec = OrderSpec {
            kind: ledger::OrderKind::Plan,
            price_micros: plan(target).price_micros as i64,
            fuel: 0,
            plan: Some(target),
            purpose: Some(ledger::OrderPurpose::Renew),
            for_period: a.period_end,
        };
        self.pay(headers, visitor, &u.id, spec).await
    }

    fn set_size(&self, headers: &HeaderMap, visitor: &Visitor, id: &str, body: &Parsed) -> anyhow::Result<Response> {
        static ID: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"^[a-z0-9]{8}$").unwrap());
        let Some(u) = self.user(headers) else { return Ok(Self::back(Some("signin"))) };
        let a = self.ledger.ensure_account(&u.id, &u.email, now_ms())?;
        let wanted = field(body, "size");
        let size = size_by_id(wanted.as_deref());
        let allowed = match (size, a.plan.plan()) {
            (Some(s), Some(p)) => sizes_for(p).iter().any(|x| x.id == s.id),
            _ => false,
        };
        let Some(size) = size.filter(|_| allowed) else {
            return Ok(self.html(&self.view(headers, visitor, Some("That size is not part of your plan.".into()), None)?, 400));
        };
        if !ID.is_match(id) || !self.ledger.set_size(id, &u.id, size.id)? {
            return Ok(self.html(&self.view(headers, visitor, Some("That project is not one of yours.".into()), None)?, 404));
        }
        Ok(Self::back(Some("size")))
    }

    /// Body parsing, then the Origin check (Fastify's preHandler runs after the body is parsed).
    async fn form(&self, headers: &HeaderMap, body: axum::body::Body) -> Result<Parsed, Response> {
        let parsed = parse_body(headers, body, self.body_limit, Parsers::FUEL).await.map_err(|e| self.body_error(headers, e))?;
        if !self.same_origin(headers) {
            return Err(self.refuse(headers, 403, NOT_FROM_US));
        }
        Ok(parsed)
    }

    fn answer(&self, headers: &HeaderMap, result: anyhow::Result<Response>) -> Response {
        result.unwrap_or_else(|e| self.failed(headers, e))
    }
}

// ---- What the rest of the API asks (see hosted.rs) ----

fn logged<T>(r: anyhow::Result<T>) -> Option<T> {
    r.map_err(|e| tracing::error!("{e:#}")).ok()
}

impl Hosted for Fuel {
    fn on(&self) -> bool {
        true
    }
    fn project_spec(&self, ws: &str) -> Option<ProjectSpec> {
        let p = logged(self.ledger.project(ws))??;
        let tier = logged(self.plan_of(&p.account))?;
        let id = tier.plan()?;
        let size = effective_size(id, Some(&p.size));
        Some(ProjectSpec { cpus: size.cpus as f64, memory_mb: size.memory_mb as f64, disk_mb: plan(id).disk_mb as f64 })
    }
    fn disk_applied(&self, ws: &str, mb: f64) {
        if logged(self.ledger.project(ws)).flatten().is_some() {
            logged(self.ledger.set_disk(ws, mb));
        }
    }
    fn disk_of(&self, ws: &str) -> Option<f64> {
        logged(self.ledger.project(ws))??.disk_mb
    }
    fn db_spec(&self, ws: &str) -> Option<DbSpec> {
        let p = logged(self.ledger.project(ws))??;
        let id = logged(self.plan_of(&p.account))?.plan()?;
        Some(DbSpec { memory_mb: plan(id).db_memory_mb as f64, disk_mb: plan(id).db_disk_mb as f64 })
    }
    fn idle_ms(&self, ws: &str, load_ms: f64) -> f64 {
        let Some(p) = logged(self.ledger.project(ws)).flatten() else { return load_ms };
        let Some(id) = logged(self.plan_of(&p.account)).and_then(Tier::plan) else { return load_ms };
        let own = plan(id).idle_minutes as f64 * 60_000.0;
        // Runverse 1 also gives way when the server is busy; paid plans sleep after their own delay only.
        if is_paid(id) { own } else { own.min(load_ms) }
    }
    fn keeps_slot(&self, ws: &str) -> bool {
        match logged(self.ledger.project(ws)).flatten() {
            Some(p) => logged(self.plan_of(&p.account)).is_some_and(is_paid),
            None => false,
        }
    }
    fn start_gate(&self, ws: &str) -> Result<(), FuelEmpty> {
        let check = || -> anyhow::Result<Option<String>> {
            let Some(payer) = self.payer.of_ws(ws)? else { return Ok(None) };
            let now = now_ms();
            self.ledger.ensure_account(&payer, "", now)?;
            if self.ledger.balances(&payer, now)?.total < START_MIN_MILLI {
                return Ok(Some(self.empty_message(&payer)?));
            }
            Ok(None)
        };
        match check() {
            Ok(Some(message)) => Err(FuelEmpty::new(message)),
            Ok(None) => {
                self.stopped_for.lock().unwrap_or_else(|e| e.into_inner()).remove(ws);
                Ok(())
            }
            Err(e) => {
                // The TS threw here (a failed start); a ledger error is logged and lets the start go on.
                tracing::error!("{e:#}");
                Ok(())
            }
        }
    }
    fn account_of(&self, req: Req<'_>) -> Option<String> {
        self.user(req.headers).map(|u| u.id)
    }
    fn project_account(&self, ws: &str) -> Option<String> {
        logged(self.ledger.project(ws)).flatten().map(|p| p.account)
    }
    fn account_limits(&self, account: &str) -> Option<AccountLimits> {
        let a = logged(self.ledger.ensure_account(account, "", now_ms()))?;
        let p = plan(a.plan.plan()?);
        let kept_now = logged(self.ledger.project_count(account))?;
        Some(AccountLimits { kept: p.kept as f64, running: p.running as f64, kept_now: kept_now as f64, plan: p.name.to_string() })
    }
    fn on_created(&self, req: Req<'_>, ws: &str) {
        if let Some(u) = self.user(req.headers) {
            logged(self.ledger.ensure_account(&u.id, &u.email, now_ms()));
            logged(self.ledger.add_project(ws, &u.id, DEFAULT_SIZE));
        }
    }
    fn adopt(&self, req: Req<'_>, ws: &str) {
        // Without this, a project made while signed out stays on the anonymous demo's fuel for good.
        if logged(self.ledger.project(ws)).flatten().is_none() {
            self.on_created(req, ws);
        }
    }
    fn run_gate(&self, req: Req<'_>) -> Result<(), FuelEmpty> {
        let check = || -> anyhow::Result<Option<String>> {
            let payer = self.payer_of_req(req.headers, req.visitor)?;
            if self.ledger.balances(&payer, now_ms())?.total <= 0 {
                return Ok(Some(self.empty_message(&payer)?));
            }
            Ok(None)
        };
        match check() {
            Ok(Some(message)) => Err(FuelEmpty::new(message)),
            Ok(None) => Ok(()),
            Err(e) => {
                tracing::error!("{e:#}");
                Ok(())
            }
        }
    }
    fn charge_run(&self, req: Req<'_>, cpu_ms: f64, wall_ms: f64) -> anyhow::Result<()> {
        let u = Usage { cpu_ms: cpu_ms.max(0.0), mem_mb_ms: RUN_MEMORY_MB * wall_ms.max(0.0), egress_bytes: 0.0 };
        let milli = fuel_milli(&u);
        if milli <= 0 {
            return Ok(());
        }
        let payer = self.payer_of_req(req.headers, req.visitor)?;
        let now = now_ms();
        self.ledger.tx(|c| {
            ledger::add_usage_in(c, &payer, "runs", &u, milli, now)?;
            ledger::burn_in(c, &payer, milli, &format!("r:{}", random_base64url(9)), now)?;
            Ok(())
        })
    }
    fn preview_bytes(&self, ws: &str, n: u64) {
        self.meter.preview_bytes(ws, n);
    }
    fn stopped_for(&self, ws: &str) -> Option<String> {
        self.stopped_for.lock().unwrap_or_else(|e| e.into_inner()).get(ws).cloned()
    }
}

// ---- Production pieces ----

/// Readings from Docker (containers) and the host's network counters (mounted read-only at FUEL_HOST_NET_DIR).
struct DockerSource {
    app: WeakAppState,
    net: HostNet,
}

#[async_trait::async_trait]
impl MeterSource for DockerSource {
    async fn running(&self) -> Vec<String> {
        if !crate::workspace::config::WS.enabled {
            return Vec::new();
        }
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        match crate::workspace::runtime::running(&app).await {
            Ok(list) => list,
            Err(e) => {
                tracing::error!("{e}");
                Vec::new()
            }
        }
    }

    async fn containers(&self, ws: &str) -> anyhow::Result<Vec<ContainerReading>> {
        use crate::workspace::docker::{DEFAULT_TIMEOUT, filters};
        let Some(app) = self.app.upgrade() else { return Ok(Vec::new()) };
        let docker = &app.workspace.docker;
        let instance = &crate::workspace::config::WS.instance;
        let mut found: Vec<Value> = Vec::new();
        for labels in [
            vec![format!("runverse.ws={ws}"), "runverse.ws.role=workspace".to_string(), format!("runverse.ws.instance={instance}")],
            vec!["runverse.db=1".to_string(), format!("runverse.workspace={ws}")],
        ] {
            let list: Vec<Value> = docker.call("GET", &format!("/containers/json?filters={}", filters(&json!({ "label": labels }))), None).await?;
            found.extend(list);
        }
        let mut out = Vec::new();
        for c in found {
            let Some(id) = c.get("Id").and_then(Value::as_str) else { continue };
            let info = docker.docker("GET", &format!("/containers/{id}/json"), None, DEFAULT_TIMEOUT).await?;
            let stats =
                docker.docker("GET", &format!("/containers/{id}/stats?stream=false&one-shot=true"), None, Duration::from_secs(10)).await?;
            let running = info.data.pointer("/State/Running").and_then(Value::as_bool).unwrap_or(false);
            if info.status != 200 || stats.status != 200 || !running {
                continue;
            }
            let num = |v: Option<&Value>| v.and_then(Value::as_f64).unwrap_or(0.0);
            let started_at = match info.data.pointer("/State/StartedAt") {
                Some(Value::String(s)) => s.clone(),
                Some(other) => other.to_string(),
                None => "undefined".into(),
            };
            let memory = Some(num(info.data.pointer("/HostConfig/Memory")))
                .filter(|m| *m != 0.0)
                .unwrap_or_else(|| num(stats.data.pointer("/memory_stats/limit")));
            out.push(ContainerReading {
                id: id.to_string(),
                started_at,
                cpu_ns: num(stats.data.pointer("/cpu_stats/cpu_usage/total_usage")).max(0.0) as u64,
                memory_bytes: memory.max(0.0) as u64,
            });
        }
        Ok(out)
    }

    async fn bridge_rx(&self, ws: &str) -> Option<u64> {
        self.net.rx_bytes(&crate::workspace::config::bridge_name(ws))
    }
}

fn production_deps(app: &AppState) -> Deps {
    let weak = app.downgrade();
    let dir = std::env::var("FUEL_HOST_NET_DIR").ok().filter(|d| !d.is_empty()).unwrap_or_else(|| "/host/net".into());
    let stop_app = weak.clone();
    let stop: StopFn = Arc::new(move |ws: String| {
        let weak = stop_app.clone();
        Box::pin(async move {
            match weak.upgrade() {
                Some(app) => crate::workspace::runtime::stop(&app, &ws).await.map_err(|e| anyhow::anyhow!("{e}")),
                None => Ok(()),
            }
        })
    });
    let owner_app = weak.clone();
    let creator_key: CreatorKey =
        Arc::new(move |ws: &str| owner_app.upgrade().and_then(|app| crate::limits::store::owner_of(&app, ws)).map(|o| o.ip_key));
    Deps {
        source: Some(Box::new(DockerSource { app: weak, net: HostNet { dir: dir.into() } })),
        stop: Some(stop),
        creator_key: Some(creator_key),
        kmerhosting: None,
    }
}

/// The install's hosted plans: made once, with the real Docker, runtime and KmerHosting.
fn service(app: &AppState) -> Option<Arc<Fuel>> {
    if let Some(f) = app.fuel.service.get() {
        return Some(f.clone());
    }
    let config = app.fuel.config.clone()?;
    let ledger = app.fuel.ledger.clone()?;
    match Fuel::new(config, ledger, app.store.clone(), app.config.body_limit, production_deps(app)) {
        Ok(f) => {
            let _ = app.fuel.service.set(Arc::new(f));
            app.fuel.service.get().cloned()
        }
        Err(e) => {
            tracing::error!("hosted plans could not start: {e:#}");
            None
        }
    }
}

/// The state the fuel routes run with: the app (production) or a [`Fuel`] alone (tests).
pub trait Host: Clone + Send + Sync + 'static {
    fn fuel_service(&self) -> Option<Arc<Fuel>>;
}

impl Host for AppState {
    fn fuel_service(&self) -> Option<Arc<Fuel>> {
        service(self)
    }
}

impl Host for Arc<Fuel> {
    fn fuel_service(&self) -> Option<Arc<Fuel>> {
        Some(self.clone())
    }
}

/// Extractor: the hosted plans.
pub struct Svc(pub Arc<Fuel>);

impl<S: Host> FromRequestParts<S> for Svc {
    type Rejection = Response;

    async fn from_request_parts(_parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        state.fuel_service().map(Svc).ok_or_else(|| ApiError::internal("hosted plans are not available").into_response())
    }
}

/// The 13 routes, with their rate limits.
pub fn routes<S: Host>() -> Router<S> {
    Router::new()
        .route("/api/account", get(account_page).route_layer(limit(30.0)))
        .route("/api/fuel", get(fuel_redirect).route_layer(limit(30.0)))
        .route("/api/account/me", get(me).route_layer(limit(60.0)))
        .route("/api/account/projects", get(projects).route_layer(limit(30.0)))
        .route("/api/fuel/login", get(login).route_layer(limit(10.0)))
        .route("/api/account/login", get(account_login))
        .route("/api/fuel/callback", get(callback).route_layer(limit(10.0)))
        .route("/api/fuel/logout", post(logout).route_layer(limit(10.0)))
        .route("/api/account/logout", post(logout).route_layer(limit(10.0)))
        .route("/api/fuel/topups", post(buy_topup).route_layer(limit(5.0)))
        .route("/api/account/plan", post(choose_plan).route_layer(limit(10.0)))
        .route("/api/account/renew", post(renew).route_layer(limit(10.0)))
        .route("/api/account/projects/{id}/size", post(set_size).route_layer(limit(20.0)))
}

/// The fuel routes; an empty router while hosted plans are off.
pub fn router(app: &AppState) -> Router<AppState> {
    if !app.fuel.enabled() {
        return Router::new();
    }
    routes::<AppState>()
}

/// Installs the hosted hooks (`app.set_hosted`) and starts the order sweep, meter and plan timers.
/// Does nothing while hosted plans are off.
pub fn init(app: &AppState) {
    if !app.fuel.enabled() {
        return;
    }
    let Some(fuel) = service(app) else { return };
    app.set_hosted(fuel.clone());
    let weak = app.downgrade();
    every(weak.clone(), SWEEP_MS, |f| async move { f.order_sweep().await });
    every(weak.clone(), fuel.config.meter_ms, |f| async move { f.meter_tick().await });
    every(weak, PLAN_SWEEP_MS, |f| async move { f.plan_sweep() });
}

/// `setInterval(work, ms)` (the first run after one period), until the app is gone.
fn every<F, Fut>(weak: WeakAppState, ms: u64, work: F)
where
    F: Fn(Arc<Fuel>) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = anyhow::Result<()>> + Send,
{
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_millis(ms.max(1)));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        timer.tick().await;
        loop {
            timer.tick().await;
            let Some(fuel) = weak.upgrade().and_then(|app| app.fuel.service.get().cloned()) else { break };
            if let Err(e) = work(fuel).await {
                tracing::error!("{e:#}");
            }
        }
    });
}

// ---- Handlers ----

async fn account_page(Svc(f): Svc, headers: HeaderMap, visitor: Visitor, RawQuery(q): RawQuery) -> Response {
    let r = f.account_page(&headers, &visitor, q.as_deref()).await;
    f.answer(&headers, r)
}

/// The address KmerHosting sends customers back to (registered with the merchant): the account page.
async fn fuel_redirect() -> Response {
    redirect("/api/account", 303)
}

/// For the editor: who is signed in, the plan, the fuel.
async fn me(Svc(f): Svc, headers: HeaderMap, visitor: Visitor) -> Response {
    let r = f.me(&headers, &visitor);
    f.answer(&headers, r)
}

/// For the editor: the signed-in account's projects with their owner keys, so any browser can open them.
async fn projects(Svc(f): Svc, headers: HeaderMap) -> Response {
    let r = f.projects(&headers);
    f.answer(&headers, r)
}

async fn login(Svc(f): Svc, headers: HeaderMap, RawQuery(q): RawQuery) -> Response {
    let r = f.login(q.as_deref());
    f.answer(&headers, r)
}

async fn account_login() -> Response {
    redirect("/api/fuel/login", 302)
}

/// The address carries the authorization code, which has no business in the log.
async fn callback(Svc(f): Svc, headers: HeaderMap, visitor: Visitor, RawQuery(q): RawQuery) -> Response {
    let r = f.callback(&headers, &visitor, q.as_deref()).await;
    f.answer(&headers, r)
}

async fn logout(Svc(f): Svc, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(res) = f.form(&headers, body).await {
        return res;
    }
    with_cookies(redirect("/api/account", 303), &[f.jar.clear(SESSION)])
}

async fn buy_topup(Svc(f): Svc, headers: HeaderMap, visitor: Visitor, body: axum::body::Body) -> Response {
    if let Err(res) = f.form(&headers, body).await {
        return res;
    }
    let r = f.buy_topup(&headers, &visitor).await;
    f.answer(&headers, r)
}

async fn choose_plan(Svc(f): Svc, headers: HeaderMap, visitor: Visitor, body: axum::body::Body) -> Response {
    let parsed = match f.form(&headers, body).await {
        Ok(p) => p,
        Err(res) => return res,
    };
    let r = f.choose_plan(&headers, &visitor, &parsed).await;
    f.answer(&headers, r)
}

async fn renew(Svc(f): Svc, headers: HeaderMap, visitor: Visitor, body: axum::body::Body) -> Response {
    if let Err(res) = f.form(&headers, body).await {
        return res;
    }
    let r = f.renew(&headers, &visitor).await;
    f.answer(&headers, r)
}

async fn set_size(Svc(f): Svc, headers: HeaderMap, visitor: Visitor, Path(id): Path<String>, body: axum::body::Body) -> Response {
    let parsed = match f.form(&headers, body).await {
        Ok(p) => p,
        Err(res) => return res,
    };
    let r = f.set_size(&headers, &visitor, &id, &parsed);
    f.answer(&headers, r)
}

#[cfg(test)]
mod tests;
