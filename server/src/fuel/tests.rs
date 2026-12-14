//! Port of api/test/fuel.test.mjs: the ledger, plans, top-ups against a fake KmerHosting (the live
//! charge-request contract: the same checks, the same Idempotency-Key gives the same request), the meter
//! with a fake source, the routes and the hooks.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::Request;
use base64::Engine as _;
use tower::ServiceExt;

use super::kmerhosting::{Charge, ChargeStatus, KhUser, KmerHostingError};
use super::ledger::{Order, OrderExtra, OrderKind, OrderPurpose, OrderStatus};
use super::meter::ContainerReading;
use super::plans::add_month;
use super::*;
use crate::limits::identity::visitor_from;

const ALICE: &str = "11111111-1111-4111-8111-111111111111";
const BOB: &str = "22222222-2222-4222-8222-222222222222";
const KH: &str = "https://kh.example";
const RETURN_URL: &str = "http://localhost:8085/api/fuel";
const ORIGIN: &str = "http://localhost:8085";
const KEY: &str = "kh_live_test_server_key";
const M: i64 = 1000;
const DAY: i64 = 86_400_000;
/// Date.UTC(2026, 11, 8, 12, 0, 0)
const T0: i64 = 1_796_731_200_000;

// ---- A fake KmerHosting ----

#[derive(Default)]
struct Seen {
    /// Charges in the order they were made, with the Idempotency-Key that made them.
    charges: Vec<(String, Charge)>,
    /// Every create call: (Idempotency-Key, JSON body).
    creates: Vec<(String, Value)>,
    account: String,
    create_status: u16,
    approval: Option<String>,
    n: u32,
}

#[derive(Clone)]
struct Mock(Arc<Mutex<Seen>>);

impl Mock {
    fn new() -> Mock {
        Mock(Arc::new(Mutex::new(Seen { account: ALICE.into(), create_status: 201, ..Default::default() })))
    }
    fn seen(&self) -> std::sync::MutexGuard<'_, Seen> {
        self.0.lock().unwrap()
    }
    fn count(&self) -> usize {
        self.seen().charges.len()
    }
    fn only(&self) -> Charge {
        let s = self.seen();
        assert_eq!(s.charges.len(), 1);
        s.charges[0].1.clone()
    }
    fn last(&self) -> Charge {
        self.seen().charges.last().unwrap().1.clone()
    }
    fn change(&self, id: &str, f: impl FnOnce(&mut Charge)) {
        let mut s = self.seen();
        let c = s.charges.iter_mut().find(|(_, c)| c.id == id).unwrap();
        f(&mut c.1);
    }
}

#[async_trait::async_trait]
impl KmerHostingApi for Mock {
    async fn account(&self, _code: &str, _verifier: &str, _redirect_uri: &str) -> Result<KhUser, KmerHostingError> {
        Ok(KhUser { id: self.seen().account.clone(), email: "a@example.com".into() })
    }

    async fn create_charge(&self, order: &Order, description: &str, return_url: &str) -> Result<Charge, KmerHostingError> {
        let mut s = self.seen();
        let key = format!("rv-fuel-{}", order.id);
        let body = json!({
            "customer_id": order.account, "amount_micros": order.price_micros, "currency": "USD", "reference": order.id,
            "description": description, "return_url": return_url,
        });
        s.creates.push((key.clone(), body));
        if s.create_status >= 400 {
            return Err(KmerHostingError::new(s.create_status, format!("KmerHosting answered {} (merchant_inactive)", s.create_status)));
        }
        let fail = |code: &str| Err(KmerHostingError::new(400, format!("KmerHosting answered 400 ({code})")));
        if order.price_micros <= 0 || order.price_micros % 10_000 != 0 {
            return fail("invalid_amount");
        }
        if description.is_empty() || description.len() > 200 {
            return fail("invalid_description");
        }
        if return_url != RETURN_URL {
            return fail("return_url_not_allowed");
        }
        if let Some((_, c)) = s.charges.iter().find(|(k, _)| *k == key) {
            return Ok(c.clone());
        }
        s.n += 1;
        let id = format!("{:08x}-0000-4000-8000-{:012x}", s.n, s.n);
        let charge = Charge {
            approval_url: s.approval.clone().unwrap_or_else(|| format!("{KH}/pay/?request={id}")),
            id,
            status: ChargeStatus::Pending,
            customer_id: order.account.clone(),
            amount_micros: order.price_micros as f64,
            currency: "USD".into(),
            reference: order.id.clone(),
        };
        s.charges.push((key, charge.clone()));
        Ok(charge)
    }

    async fn get_charge(&self, id: &str) -> Result<Charge, KmerHostingError> {
        let s = self.seen();
        s.charges
            .iter()
            .find(|(_, c)| c.id == id)
            .map(|(_, c)| c.clone())
            .ok_or_else(|| KmerHostingError::new(404, "KmerHosting answered 404 (charge_request_not_found)"))
    }
}

// ---- Set-up ----

fn env(extra: &[(&str, &str)]) -> HashMap<String, String> {
    let mut e: HashMap<String, String> = [
        ("FUEL_TOPUPS", "true"),
        ("FUEL_PUBLIC_URL", ORIGIN),
        ("FUEL_KH_CLIENT_ID", "kh_client_test"),
        ("FUEL_KH_API_KEY", KEY),
        ("FUEL_KH_API_URL", KH),
        ("FUEL_KH_OAUTH_URL", "https://kh.example/oauth"),
        ("FUEL_KH_AUTHORIZE_URL", "https://kh.example/oauth/authorize"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    for (k, v) in extra {
        e.insert(k.to_string(), v.to_string());
    }
    e
}

fn config() -> FuelConfig {
    config::fuel_config(&env(&[])).unwrap().unwrap()
}

/// A database with the tables the rest of the API makes (links and workspaces).
fn test_store() -> Store {
    let store = Store::in_memory().unwrap();
    store
        .with_conn(|c| {
            c.execute_batch("CREATE TABLE workspaces (id TEXT PRIMARY KEY, template TEXT NOT NULL, net INTEGER NOT NULL UNIQUE, created_at INTEGER NOT NULL)")
        })
        .unwrap();
    store
}

fn add_workspace(store: &Store, id: &str, n: i64) {
    store
        .with_conn(|c| {
            c.execute(
                "INSERT INTO snippets (id, language, files, stdin, created_at, folders, expires_at, delete_token, kind) VALUES (?, 'node', '[]', '', 0, '[]', ?, ?, 'workspace')",
                params![id, now_ms() + DAY, format!("tok-{id}")],
            )?;
            c.execute("INSERT INTO workspaces VALUES (?, 'node', ?, 0)", params![id, n])
        })
        .unwrap();
}

struct Service {
    ledger: Ledger,
    orders: Topups,
    mock: Mock,
}

fn service() -> Service {
    let ledger = Ledger::open(&Store::in_memory().unwrap()).unwrap();
    let mock = Mock::new();
    Service { orders: Topups::new(config(), ledger.clone(), Arc::new(mock.clone())), ledger, mock }
}

const PACK: OrderSpec =
    OrderSpec { kind: OrderKind::Topup, price_micros: 3_000_000, fuel: 4000, plan: None, purpose: None, for_period: None };

fn plan_spec(p: PlanId, purpose: OrderPurpose, for_period: Option<i64>) -> OrderSpec {
    OrderSpec { kind: OrderKind::Plan, price_micros: plan(p).price_micros as i64, fuel: 0, plan: Some(p), purpose: Some(purpose), for_period }
}

fn bal(allowance: i64, bought: i64) -> ledger::Balances {
    ledger::Balances { allowance, bought, total: allowance + bought }
}

fn unavailable(e: anyhow::Error) -> String {
    e.downcast::<Unavailable>().expect("an Unavailable").0
}

// ---- A fake meter source ----

#[derive(Default)]
struct Readings {
    ws: Vec<String>,
    containers: HashMap<String, Vec<ContainerReading>>,
    rx: HashMap<String, u64>,
}

#[derive(Clone, Default)]
struct Fake(Arc<Mutex<Readings>>);

#[async_trait::async_trait]
impl MeterSource for Fake {
    async fn running(&self) -> Vec<String> {
        self.0.lock().unwrap().ws.clone()
    }
    async fn containers(&self, ws: &str) -> anyhow::Result<Vec<ContainerReading>> {
        Ok(self.0.lock().unwrap().containers.get(ws).cloned().unwrap_or_default())
    }
    async fn bridge_rx(&self, ws: &str) -> Option<u64> {
        self.0.lock().unwrap().rx.get(ws).copied()
    }
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn reading(id: &str, started_at: &str, cpu_ns: u64, memory_mb: u64) -> ContainerReading {
    ContainerReading { id: id.into(), started_at: started_at.into(), cpu_ns, memory_bytes: memory_mb * 1_048_576 }
}

// ---- The app ----

struct App {
    fuel: Arc<Fuel>,
    router: Router,
    store: Store,
    mock: Mock,
    src: Fake,
    stopped: Arc<Mutex<Vec<String>>>,
}

fn app_with(extra_env: &[(&str, &str)], creator: Option<CreatorKey>) -> App {
    let store = test_store();
    let ledger = Ledger::open(&store).unwrap();
    let mock = Mock::new();
    let src = Fake::default();
    let stopped = Arc::new(Mutex::new(Vec::new()));
    let (seen, readings) = (stopped.clone(), src.clone());
    let stop: StopFn = Arc::new(move |ws: String| {
        seen.lock().unwrap().push(ws.clone());
        readings.0.lock().unwrap().ws.retain(|x| *x != ws);
        Box::pin(async { Ok(()) })
    });
    let creator = creator.unwrap_or_else(|| Arc::new(|ws: &str| ws.starts_with("anon").then(|| "203.0.113.7".to_string())));
    let deps = Deps { source: Some(Box::new(src.clone())), stop: Some(stop), creator_key: Some(creator), kmerhosting: Some(Arc::new(mock.clone())) };
    let config = config::fuel_config(&env(extra_env)).unwrap().unwrap();
    let fuel = Arc::new(Fuel::new(config, ledger, store.clone(), 1 << 20, deps).unwrap());
    let router = routes::<Arc<Fuel>>().with_state(fuel.clone());
    App { fuel, router, store, mock, src, stopped }
}

fn app() -> App {
    app_with(&[], None)
}

struct Res {
    status: u16,
    headers: HeaderMap,
    body: String,
}

impl Res {
    fn location(&self) -> &str {
        self.headers.get(header::LOCATION).and_then(|v| v.to_str().ok()).unwrap_or("")
    }
    fn header(&self, name: &str) -> &str {
        self.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
    }
    fn cookies(&self) -> Vec<String> {
        self.headers.get_all(header::SET_COOKIE).iter().map(|v| v.to_str().unwrap().to_string()).collect()
    }
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap()
    }
}

async fn send(router: &Router, req: Request<Body>) -> Res {
    let res = router.clone().oneshot(req).await.unwrap();
    let status = res.status().as_u16();
    let headers = res.headers().clone();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    Res { status, headers, body: String::from_utf8_lossy(&bytes).into_owned() }
}

async fn get(router: &Router, uri: &str, cookie: Option<&str>) -> Res {
    let mut req = Request::get(uri);
    if let Some(c) = cookie {
        req = req.header(header::COOKIE, c);
    }
    send(router, req.body(Body::empty()).unwrap()).await
}

/// A form post from the account page (Origin given unless `origin` is None).
async fn post_form(router: &Router, uri: &str, cookie: &str, body: &str, origin: Option<&str>) -> Res {
    let mut req = Request::post(uri).header(header::CONTENT_TYPE, "application/x-www-form-urlencoded").header(header::COOKIE, cookie);
    if let Some(o) = origin {
        req = req.header(header::ORIGIN, o);
    }
    send(router, req.body(Body::from(body.to_string())).unwrap()).await
}

fn query_of(location: &str) -> HashMap<String, String> {
    url::Url::parse(location).unwrap().query_pairs().into_owned().collect()
}

/// Signs in through the routes; returns the session cookie (name=value) and where the callback sends to.
async fn sign_in(router: &Router, next: Option<&str>) -> (String, String) {
    let uri = match next {
        Some(n) => format!("/api/fuel/login?next={}", page::uri_component(n)),
        None => "/api/fuel/login".into(),
    };
    let login = get(router, &uri, None).await;
    assert_eq!(login.status, 302);
    let to = query_of(login.location());
    assert_eq!(to["scope"], "account:read");
    assert_eq!(to["code_challenge_method"], "S256");
    assert_eq!(to["redirect_uri"], "http://localhost:8085/api/fuel/callback");
    let cookie = login.cookies()[0].split(';').next().unwrap().to_string();
    assert!(cookie.starts_with("rv_fuel_login="));
    let back = get(router, &format!("/api/fuel/callback?code=abc&state={}", to["state"]), Some(&cookie)).await;
    assert_eq!(back.status, 303);
    let session = back.cookies().into_iter().find(|c| c.starts_with("rv_account=")).expect("a session cookie");
    assert!(session.contains("HttpOnly"));
    assert!(session.contains("SameSite=Lax"));
    assert!(!session.to_lowercase().contains("domain="), "host-only: previews on other names never get it");
    (session.split(';').next().unwrap().to_string(), back.location().to_string())
}

fn req_headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
    let mut h = HeaderMap::new();
    for (k, v) in pairs {
        h.insert(*k, HeaderValue::from_str(v).unwrap());
    }
    h
}

// ---------------------------------------------------------------- configuration

#[tokio::test]
async fn off_no_routes_and_no_tables() {
    let dir = std::env::temp_dir().join(format!("rv-fuel-{}", crate::util::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let app = AppState::new(Config::for_tests(dir)).unwrap();
    if app.fuel.enabled() {
        return; // FUEL_* set in this environment
    }
    let r = router(&app).with_state(app.clone());
    assert_eq!(get(&r, "/api/fuel", None).await.status, 404);
    assert_eq!(get(&r, "/api/account", None).await.status, 404);
    let n: i64 = app.store.with_conn(|c| c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'fuel%'", [], |r| r.get(0))).unwrap();
    assert_eq!(n, 0);
    init(&app);
    assert!(!app.hosted().on());
}

// ---------------------------------------------------------------- ledger math

#[test]
fn formula() {
    // The pricing page's example: 1 h of a 1 GB project with a 256 MB database, 9 vCPU-min, 20 MB sent = 35.
    assert_eq!(fuel_milli(&Usage { cpu_ms: 9.0 * 60_000.0, mem_mb_ms: (1024.0 + 256.0) * 3_600_000.0, egress_bytes: 20e6 }), 35 * M);
    assert_eq!(fuel_milli(&Usage { cpu_ms: 600.0, mem_mb_ms: 0.0, egress_bytes: 0.0 }), 10, "0.6 s of processor time is 0.01");
    assert_eq!(fuel_milli(&Usage::default()), 0);
}

#[test]
fn allowance_first_then_bought_never_below_zero_refs_once() {
    let Service { ledger, .. } = service();
    ledger.ensure_account(ALICE, "a@example.com", T0).unwrap();
    assert_eq!(ledger.balances(ALICE, T0).unwrap(), bal(50 * M, 0));
    ledger.tx(|c| ledger::add_usage_in(c, ALICE, "x", &Usage::default(), 0, T0)).unwrap();
    // 4,000 bought (a paid top-up line), then burn 60: 50 from the allowance, 10 from bought.
    let o = ledger.open_order(ALICE, 3_000_000, 4000, OrderExtra::default()).unwrap();
    ledger.attach_charge(&o.id, "c1", "https://x/pay").unwrap();
    assert!(ledger.credit(&o.id, T0).unwrap());
    assert!(!ledger.credit(&o.id, T0).unwrap(), "credited once");
    let burned = |taken, short, left| ledger::Burned { taken, short, left };
    assert_eq!(ledger.burn(ALICE, 60 * M, "use-1", T0).unwrap(), burned(60 * M, 0, 3990 * M));
    assert_eq!(ledger.burn(ALICE, 60 * M, "use-1", T0).unwrap(), burned(0, 0, 3990 * M), "same ref");
    assert_eq!(ledger.balances(ALICE, T0).unwrap(), bal(0, 3990 * M));
    assert_eq!(ledger.burn(ALICE, 5000 * M, "use-2", T0).unwrap(), burned(3990 * M, 1010 * M, 0));
    assert_eq!(ledger.balances(ALICE, T0).unwrap().total, 0);
    assert!(ledger.burn(ALICE, -5, "use-3", T0).is_err());
}

#[test]
fn daily_refill_at_midnight_utc() {
    let Service { ledger, .. } = service();
    ledger.ensure_account(ALICE, "", T0).unwrap();
    ledger.ensure_account("ip:abc", "", T0).unwrap();
    assert_eq!(ledger.balances("ip:abc", T0).unwrap().total, 20 * M);
    ledger.burn(ALICE, 30 * M, "a", T0).unwrap();
    ledger.burn("ip:abc", 25 * M, "b", T0).unwrap();
    assert_eq!(ledger.balances(ALICE, T0).unwrap().total, 20 * M);
    assert_eq!(ledger.balances("ip:abc", T0).unwrap().total, 0, "never below zero");
    let late_tonight = T0 + 12 * 3_600_000 - 1000; // 23:59:59
    assert_eq!(ledger.balances(ALICE, late_tonight).unwrap().total, 20 * M, "same day");
    let midnight = T0 + 12 * 3_600_000;
    assert_eq!(ledger.balances(ALICE, midnight).unwrap().total, 50 * M, "refilled to 50, not 70");
    assert_eq!(ledger.balances("ip:abc", midnight).unwrap().total, 20 * M);
    assert_eq!(ledger.balances(ALICE, midnight + 1000).unwrap().total, 50 * M, "once per day");
}

#[test]
fn anonymous_data_is_kept_three_days_at_most() {
    let Service { ledger, .. } = service();
    ledger.ensure_account("ip:old", "", T0).unwrap();
    ledger.burn("ip:old", 5 * M, "x", T0).unwrap();
    assert!(ledger.purge_anon(T0 + 4 * DAY).unwrap() > 0);
    assert_eq!(ledger.account("ip:old", T0 + 4 * DAY).unwrap(), None);
}

// ---------------------------------------------------------------- subscriptions

async fn pay(s: &Service, account: &str, spec: OrderSpec) -> Order {
    s.orders.start(account, spec).await.unwrap();
    let c = s.mock.last();
    s.mock.change(&c.id, |c| c.status = ChargeStatus::Paid);
    s.orders.refresh(&c.reference).await.unwrap();
    s.ledger.order(&c.reference).unwrap().unwrap()
}

#[tokio::test]
async fn runverse_2_start_renewal_grace_and_lapse() {
    let s = service();
    let ledger = &s.ledger;
    ledger.ensure_account(ALICE, "", now_ms()).unwrap();
    let before = now_ms();
    let o = pay(&s, ALICE, plan_spec(PlanId::R2, OrderPurpose::Start, None)).await;
    assert_eq!(o.status, OrderStatus::Paid);
    assert_eq!(s.mock.last().amount_micros, 6_000_000.0);
    assert_eq!(s.mock.seen().creates.last().unwrap().1["description"], "Runverse: Runverse 2, one month");
    let a = ledger.account(ALICE, now_ms()).unwrap().unwrap();
    assert_eq!(a.plan, Tier::R2);
    let start = a.period_start.unwrap();
    assert!(start >= before && a.period_end == Some(add_month(start)));
    assert_eq!(ledger.balances(ALICE, now_ms()).unwrap(), bal(9000 * M, 0));
    assert!(!ledger.credit(&o.id, now_ms()).unwrap(), "a paid plan is applied once");

    let end = a.period_end.unwrap();
    assert!(!ledger.renewable(&a, end - 8 * DAY), "renewal opens 7 days before");
    assert!(ledger.renewable(&a, end - 6 * DAY));
    // Grace: the plan stays, no monthly fuel; bought fuel still works.
    let grace = ledger.account(ALICE, end + DAY).unwrap().unwrap();
    assert_eq!(grace.plan, Tier::R2);
    assert_eq!(ledger.balances(ALICE, end + DAY).unwrap(), bal(0, 0));
    assert!(ledger.renewable(&grace, end + DAY));
    // Not paid within 3 days: Runverse 1 with its daily 50.
    let a = ledger.account(ALICE, end + 3 * DAY + 1).unwrap().unwrap();
    assert_eq!(a.plan, Tier::R1);
    assert_eq!(a.period_end, None);
    assert_eq!(ledger.balances(ALICE, end + 3 * DAY + 1).unwrap().total, 50 * M);
}

#[tokio::test]
async fn early_renewal_downgrade_and_cancel() {
    let s = service();
    let ledger = &s.ledger;
    ledger.ensure_account(ALICE, "", now_ms()).unwrap();
    pay(&s, ALICE, plan_spec(PlanId::R3, OrderPurpose::Start, None)).await;
    let a = ledger.account(ALICE, now_ms()).unwrap().unwrap();
    let end = a.period_end.unwrap();
    assert_eq!(ledger.balances(ALICE, now_ms()).unwrap().total, 45000 * M);
    // Switch to Runverse 2 at renewal: the renewal charges Runverse 2's price.
    assert!(ledger.set_next_plan(ALICE, Some(PlanId::R2), now_ms()).unwrap());
    pay(&s, ALICE, plan_spec(PlanId::R2, OrderPurpose::Renew, Some(end))).await;
    assert_eq!(s.mock.last().amount_micros, 6_000_000.0);
    let a = ledger.account(ALICE, now_ms()).unwrap().unwrap();
    assert_eq!(a.plan, Tier::R3, "Runverse 3 until the month ends");
    assert_eq!(a.prepaid_plan, Some(PlanId::R2));
    assert!(!ledger.renewable(&a, now_ms()), "already paid");
    let a = ledger.account(ALICE, end + 1).unwrap().unwrap();
    assert_eq!((a.plan, a.period_start, a.period_end, a.prepaid_plan), (Tier::R2, Some(end), Some(add_month(end)), None));
    assert_eq!(ledger.balances(ALICE, end + 1).unwrap(), bal(9000 * M, 0), "the old allowance expired");
    // Cancel: back to Runverse 1 at the end of the month, no charge.
    ledger.set_next_plan(ALICE, Some(PlanId::R1), end + 2).unwrap();
    assert_eq!(ledger.account(ALICE, add_month(end) - 1).unwrap().unwrap().plan, Tier::R2);
    assert_eq!(ledger.account(ALICE, add_month(end) + 1).unwrap().unwrap().plan, Tier::R1);
}

#[test]
fn grace_renewal_upgrade_and_late_renewal() {
    let Service { ledger, .. } = service();
    ledger.ensure_account(ALICE, "", T0).unwrap();
    let buy = |p: PlanId, purpose, for_period, at| {
        let o = ledger
            .open_order(ALICE, plan(p).price_micros as i64, 0, OrderExtra { kind: Some(OrderKind::Plan), plan: Some(p), purpose: Some(purpose), for_period })
            .unwrap();
        ledger.attach_charge(&o.id, &format!("c-{}", o.id), "https://pay.example/x").unwrap();
        assert!(ledger.credit(&o.id, at).unwrap());
    };
    let span = |at: i64| {
        let a = ledger.account(ALICE, at).unwrap().unwrap();
        (a.plan, a.period_start, a.period_end)
    };
    buy(PlanId::R2, OrderPurpose::Start, None, T0);
    assert_eq!(span(T0), (Tier::R2, Some(T0), Some(add_month(T0))));
    let end = add_month(T0);
    buy(PlanId::R2, OrderPurpose::Renew, Some(end), end + DAY); // paid during the grace period
    assert_eq!(span(end + DAY), (Tier::R2, Some(end), Some(add_month(end))));
    assert_eq!(ledger.balances(ALICE, end + DAY).unwrap().allowance, 9000 * M);
    let mid = end + 10 * DAY;
    buy(PlanId::R3, OrderPurpose::Start, None, mid); // upgrade
    assert_eq!(span(mid), (Tier::R3, Some(mid), Some(add_month(mid))));
    assert_eq!(ledger.balances(ALICE, mid).unwrap().allowance, 45000 * M);
    let late = add_month(mid) + 5 * DAY;
    assert_eq!(ledger.account(ALICE, late).unwrap().unwrap().plan, Tier::R1, "lapsed after the grace period");
    buy(PlanId::R3, OrderPurpose::Renew, Some(add_month(mid)), late); // the old renewal paid at last: a fresh month
    assert_eq!(span(late), (Tier::R3, Some(late), Some(add_month(late))));
}

#[tokio::test]
async fn one_open_payment_of_each_kind() {
    let s = service();
    s.ledger.ensure_account(ALICE, "", now_ms()).unwrap();
    s.orders.start(ALICE, plan_spec(PlanId::R2, OrderPurpose::Start, None)).await.unwrap();
    s.orders.start(ALICE, plan_spec(PlanId::R2, OrderPurpose::Start, None)).await.unwrap();
    assert_eq!(s.mock.count(), 1);
    let e = s.orders.start(ALICE, plan_spec(PlanId::R3, OrderPurpose::Start, None)).await.unwrap_err();
    assert!(unavailable(e).contains("waiting for your approval"));
    s.orders.start(ALICE, PACK).await.unwrap(); // a top-up is a different kind
    assert_eq!(s.mock.count(), 2);
}

// ---------------------------------------------------------------- top-up orders (KmerHosting contract)

#[tokio::test]
async fn a_paid_topup_is_credited_once_at_the_server_price() {
    let s = service();
    let page = s.orders.start(ALICE, PACK).await.unwrap();
    let charge = s.mock.only();
    assert_eq!(page, format!("{KH}/pay/?request={}", charge.id));
    assert_eq!(charge.amount_micros, 3_000_000.0);
    let (key, body) = s.mock.seen().creates[0].clone();
    assert_eq!(key, format!("rv-fuel-{}", charge.reference));
    assert_eq!(
        body,
        json!({
            "customer_id": ALICE, "amount_micros": 3_000_000, "currency": "USD", "reference": charge.reference,
            "description": "Runverse: 4,000 Compute Fuel", "return_url": RETURN_URL,
        })
    );
    s.orders.refresh(&charge.reference).await.unwrap();
    assert_eq!(s.ledger.balances(ALICE, now_ms()).unwrap().bought, 0, "nothing before it is paid");
    s.mock.change(&charge.id, |c| c.status = ChargeStatus::Paid);
    let (a, b, c) = tokio::join!(s.orders.refresh(&charge.reference), s.orders.refresh(&charge.reference), s.orders.sweep());
    a.unwrap();
    b.unwrap();
    c.unwrap();
    s.orders.refresh(&charge.reference).await.unwrap();
    assert_eq!(s.ledger.balances(ALICE, now_ms()).unwrap().bought, 4000 * M);
    assert!(!s.ledger.credit(&charge.reference, now_ms()).unwrap());
    assert_eq!(s.ledger.order(&charge.reference).unwrap().unwrap().status, OrderStatus::Paid);
}

#[tokio::test]
async fn a_lost_answer_is_retried_with_the_same_key() {
    let s = service();
    s.mock.seen().create_status = 503;
    let e = s.orders.start(ALICE, PACK).await.unwrap_err();
    assert!(unavailable(e).contains("Nothing was charged"));
    assert_eq!(s.ledger.orders(ALICE).unwrap()[0].status, OrderStatus::Creating);
    s.mock.seen().create_status = 201;
    s.orders.sweep().await.unwrap();
    let keys: Vec<String> = s.mock.seen().creates.iter().map(|(k, _)| k.clone()).collect();
    assert_eq!(keys.len(), 2);
    assert_eq!(keys[0], keys[1]);
    assert_eq!(s.ledger.orders(ALICE).unwrap()[0].status, OrderStatus::Pending);
}

#[tokio::test]
async fn a_refused_payment_request_fails_the_order() {
    let s = service();
    s.mock.seen().create_status = 403;
    let e = s.orders.start(ALICE, PACK).await.unwrap_err();
    assert!(unavailable(e).contains("not available"));
    assert_eq!(s.ledger.orders(ALICE).unwrap()[0].status, OrderStatus::Failed);
    assert_eq!(s.ledger.balances(ALICE, now_ms()).unwrap().bought, 0);
}

#[tokio::test]
async fn a_paid_answer_that_does_not_match_is_not_credited() {
    type Change = fn(&mut Charge);
    let changes: [(&str, Change); 4] = [
        ("amount", |c| c.amount_micros = 1.0),
        ("currency", |c| c.currency = "XAF".into()),
        ("customer", |c| c.customer_id = BOB.into()),
        ("reference", |c| c.reference = "other".into()),
    ];
    for (name, change) in changes {
        let s = service();
        s.orders.start(ALICE, plan_spec(PlanId::R2, OrderPurpose::Start, None)).await.unwrap();
        let charge = s.mock.only();
        s.mock.change(&charge.id, |c| {
            change(c);
            c.status = ChargeStatus::Paid;
        });
        s.orders.refresh(&charge.reference).await.unwrap();
        assert_eq!(s.ledger.order(&charge.reference).unwrap().unwrap().status, OrderStatus::Review, "{name}");
        assert_eq!(s.ledger.account(ALICE, now_ms()).unwrap().map_or(Tier::R1, |a| a.plan), Tier::R1, "{name}: no plan given");
        assert_eq!(s.ledger.balances(BOB, now_ms()).unwrap().bought, 0);
    }
}

#[tokio::test]
async fn a_cancelled_order_closes_and_a_new_one_can_be_made() {
    let s = service();
    s.orders.start(ALICE, PACK).await.unwrap();
    s.mock.change(&s.mock.only().id, |c| c.status = ChargeStatus::Cancelled);
    s.orders.start(ALICE, PACK).await.unwrap();
    assert_eq!(s.mock.count(), 2);
    let mut statuses: Vec<&str> = s.ledger.orders(ALICE).unwrap().iter().map(|o| o.status.as_str()).collect();
    statuses.sort();
    assert_eq!(statuses, ["cancelled", "pending"]);
}

#[tokio::test]
async fn an_approval_address_outside_kmerhosting_is_never_followed() {
    let s = service();
    s.mock.seen().approval = Some("https://evil.example/pay".into());
    let e = s.orders.start(ALICE, PACK).await.unwrap_err();
    assert!(unavailable(e).contains("not available"));
}

// ---------------------------------------------------------------- metering

#[tokio::test]
async fn metering_cpu_memory_and_data_idempotent_and_empty() {
    let Service { ledger, .. } = service();
    ledger.ensure_account(ALICE, "", T0).unwrap();
    let src = Fake::default();
    let started = iso(T0 - 7 * DAY); // running long before the first reading
    {
        let mut s = src.0.lock().unwrap();
        s.ws = vec!["ws000001".into()];
        s.containers.insert("ws000001".into(), vec![reading("cws", &started, 1_000_000_000_000, 1024), reading("cdb", &started, 500_000_000_000, 256)]);
        s.rx.insert("ws000001".into(), 1_000_000_000);
    }
    let owner = || -> meter::AccountOf { Box::new(|ws: &str| (ws == "ws000001").then(|| ALICE.to_string())) };
    let m = Meter::new(ledger.clone(), Box::new(src.clone()), owner(), 60_000);
    let r = m.tick(T0).await.unwrap();
    assert!(r.charged.is_empty(), "the first reading is a baseline only");
    // One minute later: 30 s of CPU, 1.25 GB reserved for a minute, 20 MB sent by the bridge, 5 MB by the preview.
    {
        let mut s = src.0.lock().unwrap();
        let c = s.containers.get_mut("ws000001").unwrap();
        c[0].cpu_ns += 20_000_000_000;
        c[1].cpu_ns += 10_000_000_000;
        s.rx.insert("ws000001".into(), 1_020_000_000);
    }
    m.preview_bytes("ws000001", 5_000_000);
    let r = m.tick(T0 + 60_000).await.unwrap();
    let want = fuel_milli(&Usage { cpu_ms: 30_000.0, mem_mb_ms: 1280.0 * 60_000.0, egress_bytes: 25e6 });
    assert_eq!(want, 500 + 417 + 1250);
    assert_eq!(r.charged.get(ALICE), Some(&want));
    assert_eq!(ledger.balances(ALICE, T0 + 60_000).unwrap().total, 50 * M - want);
    // A restarted API (new meter, same database) reading the same counters charges nothing more.
    let m = Meter::new(ledger.clone(), Box::new(src.clone()), owner(), 60_000);
    let r = m.tick(T0 + 60_000).await.unwrap();
    assert_eq!(r.charged.get(ALICE).copied().unwrap_or(0), 0);
    let u = ledger.usage(ALICE, "2026-12-01").unwrap();
    assert_eq!(u.len(), 1);
    assert_eq!((u[0].ws.as_str(), u[0].cpu_ms, u[0].egress_bytes, u[0].fuel_milli), ("ws000001", 30_000, 25_000_000, want));
    // Lots of CPU: the tank runs dry and the account is reported empty.
    src.0.lock().unwrap().containers.get_mut("ws000001").unwrap()[0].cpu_ns += 3_600_000_000_000;
    let r = m.tick(T0 + 120_000).await.unwrap();
    assert!(r.empty.contains(ALICE));
    assert_eq!(ledger.balances(ALICE, T0 + 120_000).unwrap().total, 0);
    // A restarted container (new start time) counts from its start; a reset bridge counter from zero.
    {
        let mut s = src.0.lock().unwrap();
        s.containers.insert("ws000001".into(), vec![reading("cws", &iso(T0 + 150_000), 6_000_000_000, 1024)]);
        s.rx.insert("ws000001".into(), 1_000_000);
    }
    m.tick(T0 + 180_000).await.unwrap();
    assert_eq!(ledger.balances(ALICE, T0 + 180_000).unwrap().total, 0, "still empty the same day");
    let u2 = &ledger.usage(ALICE, "2026-12-01").unwrap()[0];
    assert!(u2.cpu_ms >= 30_000 + 3_600_000 + 6_000, "the restarted container counted from its start");
}

// ---------------------------------------------------------------- the routes

#[tokio::test]
async fn sign_in_choose_runverse_2_pay_and_come_back() {
    let App { router, mock, fuel, .. } = app();
    assert!(get(&router, "/api/account", None).await.body.contains("Anonymous demo"));
    let pick = get(&router, "/api/account?plan=r2", None).await;
    assert_eq!(pick.status, 302, "the pricing page link signs in first");
    assert_eq!(pick.location(), "/api/fuel/login?next=%2Fapi%2Faccount%3Fplan%3Dr2");
    let (cookie, location) = sign_in(&router, Some("/api/account?plan=r2")).await;
    assert_eq!(location, "/api/account?plan=r2");
    assert!(get(&router, &location, Some(&cookie)).await.body.contains("Choose Runverse 2?"));

    // Runverse 1 cannot buy top-ups.
    let topup = post_form(&router, "/api/fuel/topups", &cookie, "x=1", Some(ORIGIN)).await;
    assert_eq!(topup.status, 403);
    assert_eq!(mock.count(), 0);

    assert_eq!(post_form(&router, "/api/account/plan", &cookie, "plan=r2", None).await.status, 403, "no Origin");
    let preview = post_form(&router, "/api/account/plan", &cookie, "plan=r2", Some("https://rv-abc-3000.host77.example.com")).await;
    assert_eq!(preview.status, 403, "a preview");
    assert_eq!(mock.count(), 0);
    let go = post_form(&router, "/api/account/plan", &cookie, "plan=r2&price=1&amount_micros=1", Some(ORIGIN)).await;
    assert_eq!(go.status, 303);
    assert_eq!(go.location(), format!("{KH}/pay/?request={}", mock.only().id));
    assert_eq!(mock.only().amount_micros, 6_000_000.0, "the price is the server's");

    mock.change(&mock.only().id, |c| c.status = ChargeStatus::Paid);
    let back = get(&router, "/api/fuel", Some(&cookie)).await;
    assert_eq!(back.location(), "/api/account");
    let page = get(&router, "/api/account", Some(&cookie)).await;
    assert!(page.body.contains("<h2>Runverse 2</h2>"));
    assert!(page.body.contains("9,000</p>"));
    assert!(!page.body.contains(KEY) && !format!("{:?}", page.headers).contains(KEY));
    assert_eq!(fuel.ledger().account(ALICE, now_ms()).unwrap().unwrap().plan, Tier::R2);

    let me = get(&router, "/api/account/me", Some(&cookie)).await.json();
    assert_eq!(me["plan"]["id"], "r2");
    assert_eq!(me["fuel"]["total"], 9000);
    assert_eq!(me["signedIn"], true);

    let buy = post_form(&router, "/api/fuel/topups", &cookie, "x=1", Some(ORIGIN)).await;
    assert_eq!(buy.status, 303);
    assert_eq!(mock.last().amount_micros, 3_000_000.0);
}

#[tokio::test]
async fn forged_state_and_cookies_are_refused_projects_belong_to_their_account() {
    let App { router, mock, fuel, store, .. } = app();
    assert_eq!(get(&router, "/api/fuel/callback?code=abc&state=x", None).await.status, 400);
    assert_eq!(get(&router, "/api/account/projects", None).await.status, 401);
    mock.seen().account = BOB.into();
    let (cookie, _) = sign_in(&router, None).await;
    let (payload, signature) = cookie["rv_account=".len()..].split_once('.').unwrap();
    let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let text = String::from_utf8(b64.decode(payload).unwrap()).unwrap().replace(BOB, ALICE);
    let forged = format!("rv_account={}.{signature}", b64.encode(text));
    assert!(get(&router, "/api/account", Some(&forged)).await.body.contains("Sign in with KmerHosting"));
    assert_eq!(get(&router, "/api/account/projects", Some(&forged)).await.status, 401);

    add_workspace(&store, "abcd2345", 1);
    add_workspace(&store, "efgh2345", 2);
    fuel.ledger().add_project("abcd2345", BOB, "1x1").unwrap();
    fuel.ledger().add_project("efgh2345", ALICE, "1x1").unwrap();
    let list = get(&router, "/api/account/projects", Some(&cookie)).await.json();
    let ids: Vec<(String, String)> = list["projects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["id"].as_str().unwrap().into(), p["token"].as_str().unwrap().into()))
        .collect();
    assert_eq!(ids, [("abcd2345".to_string(), "tok-abcd2345".to_string())], "only Bob's project, with its key");
    let size = |id: &str, s: &str| {
        let (uri, body) = (format!("/api/account/projects/{id}/size"), format!("size={s}"));
        let (router, cookie) = (router.clone(), cookie.clone());
        async move { post_form(&router, &uri, &cookie, &body, Some(ORIGIN)).await }
    };
    assert_eq!(size("efgh2345", "1x1").await.status, 404, "not Bob's");
    assert_eq!(size("abcd2345", "2x4").await.status, 400, "bigger than Runverse 1 allows");
    let done = size("abcd2345", "1x1").await;
    assert_eq!(done.status, 303);
    assert_eq!(done.location(), "/api/account?note=size");
}

#[tokio::test]
async fn logout_clears_the_session() {
    let App { router, .. } = app();
    let (cookie, _) = sign_in(&router, None).await;
    let out = post_form(&router, "/api/account/logout", &cookie, "", Some(ORIGIN)).await;
    assert_eq!(out.status, 303);
    assert_eq!(out.location(), "/api/account");
    assert!(out.cookies().iter().any(|c| c.starts_with("rv_account=;") && c.contains("Max-Age=0")));
    assert_eq!(get(&router, "/api/account/login", None).await.location(), "/api/fuel/login");
}

#[tokio::test]
async fn hooks_plan_limits_empty_tank_and_the_anonymous_demo() {
    let App { router, store, fuel, .. } = app();
    let (cookie, _) = sign_in(&router, None).await;
    add_workspace(&store, "mine2345", 3);
    let headers = req_headers(&[("cookie", &cookie)]);
    let visitor = visitor_from(&headers, None, None);
    let req = Req { headers: &headers, visitor: &visitor };
    let h: &dyn Hosted = fuel.as_ref();
    assert!(h.on());
    h.on_created(req, "mine2345");
    assert_eq!(h.project_account("mine2345").as_deref(), Some(ALICE));
    // Made while signed out, opened after signing in: it moves to the account. Signed out, nothing moves.
    let anon = req_headers(&[]);
    h.adopt(Req { headers: &anon, visitor: &visitor }, "old23456");
    assert_eq!(h.project_account("old23456"), None);
    h.adopt(req, "old23456");
    assert_eq!(h.project_account("old23456").as_deref(), Some(ALICE));
    assert_eq!(h.account_of(req).as_deref(), Some(ALICE));
    assert_eq!(h.project_spec("mine2345"), Some(ProjectSpec { cpus: 1.0, memory_mb: 1024.0, disk_mb: 3072.0 }));
    assert_eq!(h.db_spec("mine2345"), Some(DbSpec { memory_mb: 256.0, disk_mb: 512.0 }));
    assert_eq!(h.idle_ms("mine2345", 10.0 * 60_000.0), 10.0 * 60_000.0, "Runverse 1 gives way when busy");
    assert_eq!(h.idle_ms("mine2345", 60.0 * 60_000.0), 30.0 * 60_000.0);
    assert_eq!(h.account_limits(ALICE), Some(AccountLimits { kept: 10.0, running: 2.0, kept_now: 1.0, plan: "Runverse 1".into() }));
    assert!(!h.keeps_slot("mine2345"));
    assert_eq!(h.project_spec("anon2345"), None, "anonymous projects keep the install defaults");
    h.disk_applied("mine2345", 3072.0);
    assert_eq!(h.disk_of("mine2345"), Some(3072.0));

    h.start_gate("mine2345").unwrap();
    let left = fuel.ledger().balances(ALICE, now_ms()).unwrap().total;
    fuel.ledger().burn(ALICE, left, "drain", now_ms()).unwrap();
    assert!(h.start_gate("mine2345").is_err());
    let e = h.run_gate(req).unwrap_err();
    assert!(e.message.contains("50 Compute Fuel for today are used up"), "{}", e.message);
    assert_eq!(e.link, "/api/account");

    // Anonymous: 20 per day for the address (as nginx resolved it), IPv6 per /64.
    let from = |ip: &str| req_headers(&[("x-rv-client-ip", ip)]);
    let run_gate = |ip: &str| {
        let headers = from(ip);
        let visitor = visitor_from(&headers, None, None);
        h.run_gate(Req { headers: &headers, visitor: &visitor })
    };
    let charge_run = |ip: &str, cpu_ms: f64| {
        let headers = from(ip);
        let visitor = visitor_from(&headers, None, None);
        h.charge_run(Req { headers: &headers, visitor: &visitor }, cpu_ms, 0.0).unwrap();
    };
    run_gate("198.51.100.9").unwrap();
    charge_run("198.51.100.9", 60_000.0 * 25.0); // 25 vCPU-minutes: more than the 20 there are
    let e = run_gate("198.51.100.9").unwrap_err();
    assert!(e.message.contains("anonymous demo's 20 Compute Fuel") && e.message.contains("Sign in with KmerHosting"), "{}", e.message);
    charge_run("2001:db8:1:2::1", 60_000.0 * 25.0);
    assert!(run_gate("2001:db8:1:2:ffff::9").is_err(), "same /64");
    run_gate("2001:db8:1:3::1").unwrap();
    run_gate("198.51.100.10").unwrap();
    // An anonymous project is paid by the address that created it.
    h.start_gate("anon0001").unwrap(); // the creator's address, 203.0.113.7, still has its 20
    let ids: Vec<String> = store
        .with_conn(|c| {
            let mut st = c.prepare("SELECT id FROM fuel_accounts")?;
            st.query_map([], |r| r.get(0))?.collect()
        })
        .unwrap();
    let ids = ids.join(" ");
    assert!(!ids.contains("198.51") && !ids.contains("2001:db8") && !ids.contains("203.0"), "no address in the clear: {ids}");
}

#[tokio::test]
async fn the_meter_stops_an_empty_accounts_running_projects_and_says_why() {
    let App { fuel, store, src, stopped, .. } = app_with(&[("FUEL_METER_SECONDS", "1")], Some(Arc::new(|_: &str| Some("203.0.113.50".to_string()))));
    add_workspace(&store, "anon2345", 4);
    {
        let mut s = src.0.lock().unwrap();
        s.ws = vec!["anon2345".into()];
        // Started half a second ago and already used 30 vCPU-minutes: more than the demo's 20.
        s.containers.insert("anon2345".into(), vec![reading("c10", &iso(now_ms() - 500), 30 * 60_000_000_000, 2048)]);
    }
    fuel.meter_tick().await.unwrap();
    assert_eq!(*stopped.lock().unwrap(), ["anon2345"]);
    let h: &dyn Hosted = fuel.as_ref();
    assert!(h.stopped_for("anon2345").unwrap().contains("anonymous demo"));
    assert!(h.start_gate("anon2345").is_err());
    fuel.plan_sweep().unwrap();
    fuel.order_sweep().await.unwrap();
}

#[tokio::test]
async fn browsers_get_pages_programs_get_json() {
    let App { router, .. } = app();
    let res = get(&router, "/api/account", None).await;
    assert_eq!(res.status, 200);
    assert!(res.header("content-type").starts_with("text/html"));
    assert!(res.header("cache-control").contains("no-transform"));
    assert_eq!(res.header("x-frame-options"), "DENY");
    // The one script is the one the policy allows.
    let scripts: Vec<&str> = res.body.match_indices("<script").map(|(i, _)| &res.body[i..]).collect();
    assert_eq!(scripts.len(), 1);
    let open = scripts[0].find('>').unwrap() + 1;
    let close = scripts[0].find("</script>").unwrap();
    let hash = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(&scripts[0].as_bytes()[open..close]));
    assert!(res.header("content-security-policy").contains(&format!("script-src 'sha256-{hash}';")));
    assert!(res.header("content-security-policy").contains("https://kh.example"));

    let post = |accept: &'static str| {
        let req = Request::post("/api/account/renew")
            .header(header::ORIGIN, "https://evil.example")
            .header(header::ACCEPT, accept)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(Body::empty())
            .unwrap();
        send(&router, req)
    };
    let page = post("text/html,*/*").await;
    assert_eq!(page.status, 403);
    assert!(page.header("content-type").contains("text/html"));
    assert!(page.body.contains("This request did not come from Runverse."));
    let json = post("*/*").await;
    assert_eq!(json.status, 403);
    assert_eq!(json.json()["message"], "This request did not come from Runverse.");

    // A body that cannot be parsed: a page for browsers, the root handler's 502 for programs.
    let bad = |accept: &'static str| {
        let req = Request::post("/api/account/plan")
            .header(header::ORIGIN, ORIGIN)
            .header(header::ACCEPT, accept)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("{"))
            .unwrap();
        send(&router, req)
    };
    assert_eq!(bad("text/html").await.status, 400);
    assert_eq!(bad("*/*").await.status, 502);
    // Rate limits answer pages to browsers too.
    let mut last = None;
    for _ in 0..11 {
        last = Some(send(&router, Request::get("/api/fuel/login").header(header::ACCEPT, "text/html").body(Body::empty()).unwrap()).await);
    }
    let last = last.unwrap();
    assert_eq!(last.status, 429);
    assert!(last.header("content-type").starts_with("text/html"));
}

#[test]
fn query_parameters_given_once() {
    assert_eq!(query_one(Some("plan=r2"), "plan").as_deref(), Some("r2"));
    assert_eq!(query_one(Some("plan=r2&plan=r3"), "plan"), None);
    assert_eq!(query_one(None, "plan"), None);
}
