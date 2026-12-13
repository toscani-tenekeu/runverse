//! Port of api/src/fuel/ledger.ts: accounts, fuel lines (allowance and bought buckets), usage, meter
//! counters, projects and orders, in `$DATA_DIR/runverse.db` (tables `fuel_*`). Tables are made only
//! when hosted plans are on.
//!
//! A balance is the sum of its ledger lines, never a stored number. Amounts are whole thousandths of a fuel
//! unit ("milli"), so small runs can be counted without rounding.
//!
//! Two buckets: "allowance" (the plan's daily or monthly fuel; what is left expires when the period changes)
//! and "bought" (top-ups; never expire). Usage takes from the allowance first, then from bought fuel, and
//! never goes below zero. Every line has a unique ref, so replaying any step adds nothing.
//!
//! The store's connection sits behind a mutex, so the work is done by functions over `&Connection` (the
//! `*_in` functions can be called inside [`Ledger::tx`]); the methods lock it once per call.

use anyhow::{Context as _, bail};
use rusqlite::types::Type;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;

use super::plans::{GRACE_MS, Period, PlanId, RENEW_WINDOW_MS, Tier, Usage, add_month, is_paid, next_utc_midnight, plan, utc_day};
use crate::config::{js_round, now_ms};
use crate::store::Store;
use crate::util::random_hex;

pub const MILLI: i64 = 1000;

const ANON_KEEP_MS: i64 = 3 * 86_400_000;

/// creating: KmerHosting has not answered yet. review: paid, but not what we asked for; not credited.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderStatus {
    Creating,
    Pending,
    Paid,
    Cancelled,
    Expired,
    Failed,
    Review,
}

impl OrderStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            OrderStatus::Creating => "creating",
            OrderStatus::Pending => "pending",
            OrderStatus::Paid => "paid",
            OrderStatus::Cancelled => "cancelled",
            OrderStatus::Expired => "expired",
            OrderStatus::Failed => "failed",
            OrderStatus::Review => "review",
        }
    }
    pub fn parse(s: &str) -> Option<OrderStatus> {
        Some(match s {
            "creating" => OrderStatus::Creating,
            "pending" => OrderStatus::Pending,
            "paid" => OrderStatus::Paid,
            "cancelled" => OrderStatus::Cancelled,
            "expired" => OrderStatus::Expired,
            "failed" => OrderStatus::Failed,
            "review" => OrderStatus::Review,
            _ => return None,
        })
    }
    /// Not finished yet: creating or pending.
    pub fn open(self) -> bool {
        matches!(self, OrderStatus::Creating | OrderStatus::Pending)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderKind {
    Topup,
    Plan,
}

impl OrderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            OrderKind::Topup => "topup",
            OrderKind::Plan => "plan",
        }
    }
}

/// start: a new plan (or an upgrade) from the moment it is paid. renew: the next month of the current plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderPurpose {
    Start,
    Renew,
}

impl OrderPurpose {
    pub fn as_str(self) -> &'static str {
        match self {
            OrderPurpose::Start => "start",
            OrderPurpose::Renew => "renew",
        }
    }
}

/// A `fuel_orders` row (snake_case, as the TS row objects were).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Order {
    pub id: String,
    pub account: String,
    pub price_micros: i64,
    pub fuel_milli: i64,
    pub status: OrderStatus,
    pub charge_id: Option<String>,
    pub approval_url: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub kind: OrderKind,
    pub plan: Option<PlanId>,
    pub purpose: Option<OrderPurpose>,
    /// renew: the end of the period this order renews.
    pub for_period: Option<i64>,
}

/// A `fuel_accounts` row.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Account {
    pub id: String,
    pub email: String,
    pub plan: Tier,
    /// Paid plans: the month that is paid for.
    pub period_start: Option<i64>,
    pub period_end: Option<i64>,
    /// Paid plans: what follows this period (r1 = cancel at the end, another paid plan = switch at renewal).
    pub next_plan: Option<PlanId>,
    /// A renewal already paid for the next period (paid before the current one ended).
    pub prepaid_plan: Option<PlanId>,
    pub allowance_key: Option<String>,
    pub empty_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UsageRow {
    pub day: String,
    pub ws: String,
    pub cpu_ms: i64,
    pub mem_mb_ms: i64,
    pub egress_bytes: i64,
    pub fuel_milli: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct Balances {
    pub allowance: i64,
    pub bought: i64,
    pub total: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PeriodInfo {
    pub key: String,
    pub amount: i64,
    pub ends_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Burned {
    pub taken: i64,
    pub short: i64,
    pub left: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectRow {
    pub ws: String,
    pub account: String,
    pub size: String,
    /// Disk quota last applied (MB); a number as the TS stored it.
    pub disk_mb: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AccountProject {
    pub ws: String,
    pub size: String,
    pub created_at: i64,
    pub template: String,
}

/// The last counter read from a container or a bridge (`fuel_meter`).
#[derive(Debug, Clone, PartialEq)]
pub struct MeterRow {
    pub started: String,
    pub value: i64,
    pub at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct OrderExtra {
    pub kind: Option<OrderKind>,
    pub plan: Option<PlanId>,
    pub purpose: Option<OrderPurpose>,
    pub for_period: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Bucket {
    Allowance,
    Bought,
}

impl Bucket {
    fn as_str(self) -> &'static str {
        match self {
            Bucket::Allowance => "allowance",
            Bucket::Bought => "bought",
        }
    }
}

fn bad_value(idx: usize, what: &str, value: &str) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(idx, Type::Text, format!("unexpected {what} {value:?}").into())
}

fn account_row(r: &Row<'_>) -> rusqlite::Result<Account> {
    let tier: String = r.get("plan")?;
    let plan_of = |name: &str| -> rusqlite::Result<Option<PlanId>> {
        Ok(r.get::<_, Option<String>>(name)?.as_deref().and_then(PlanId::parse))
    };
    Ok(Account {
        id: r.get("id")?,
        email: r.get("email")?,
        plan: Tier::parse(&tier).ok_or_else(|| bad_value(2, "plan", &tier))?,
        period_start: r.get("period_start")?,
        period_end: r.get("period_end")?,
        next_plan: plan_of("next_plan")?,
        prepaid_plan: plan_of("prepaid_plan")?,
        allowance_key: r.get("allowance_key")?,
        empty_at: r.get("empty_at")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

fn order_row(r: &Row<'_>) -> rusqlite::Result<Order> {
    let status: String = r.get("status")?;
    let kind: String = r.get("kind")?;
    let purpose: Option<String> = r.get("purpose")?;
    Ok(Order {
        id: r.get("id")?,
        account: r.get("account")?,
        price_micros: r.get("price_micros")?,
        fuel_milli: r.get("fuel_milli")?,
        status: OrderStatus::parse(&status).ok_or_else(|| bad_value(4, "order status", &status))?,
        charge_id: r.get("charge_id")?,
        approval_url: r.get("approval_url")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        kind: match kind.as_str() {
            "plan" => OrderKind::Plan,
            "topup" => OrderKind::Topup,
            other => return Err(bad_value(9, "order kind", other)),
        },
        plan: r.get::<_, Option<String>>("plan")?.as_deref().and_then(PlanId::parse),
        purpose: match purpose.as_deref() {
            Some("start") => Some(OrderPurpose::Start),
            Some("renew") => Some(OrderPurpose::Renew),
            _ => None,
        },
        for_period: r.get("for_period")?,
    })
}

/// Runs `work` in one IMMEDIATE transaction, or inside the one already open (nested calls join it).
/// A failure (or a panic) rolls it back.
fn in_tx<T>(c: &Connection, work: impl FnOnce() -> anyhow::Result<T>) -> anyhow::Result<T> {
    if !c.is_autocommit() {
        return work();
    }
    struct Guard<'a>(&'a Connection, bool);
    impl Drop for Guard<'_> {
        fn drop(&mut self) {
            if !self.1 {
                let _ = self.0.execute_batch("ROLLBACK");
            }
        }
    }
    c.execute_batch("BEGIN IMMEDIATE")?;
    let mut guard = Guard(c, false);
    let result = work()?;
    guard.1 = true;
    c.execute_batch("COMMIT")?;
    Ok(result)
}

fn row(c: &Connection, id: &str) -> anyhow::Result<Option<Account>> {
    Ok(c.query_row("SELECT * FROM fuel_accounts WHERE id = ?", [id], account_row).optional()?)
}

fn must_row(c: &Connection, id: &str) -> anyhow::Result<Account> {
    row(c, id)?.with_context(|| format!("fuel account {id} is gone"))
}

fn bucket(c: &Connection, id: &str, b: Bucket) -> anyhow::Result<i64> {
    Ok(c.query_row(
        "SELECT COALESCE(SUM(delta_milli), 0) AS n FROM fuel_lines WHERE account = ? AND bucket = ?",
        params![id, b.as_str()],
        |r| r.get(0),
    )?)
}

fn has_ref(c: &Connection, reference: &str) -> anyhow::Result<bool> {
    Ok(c.query_row("SELECT 1 FROM fuel_lines WHERE ref = ? LIMIT 1", [reference], |_| Ok(())).optional()?.is_some())
}

fn line(c: &Connection, account: &str, b: Bucket, milli: i64, reference: &str, at: i64) -> anyhow::Result<()> {
    if milli != 0 {
        c.execute(
            "INSERT OR IGNORE INTO fuel_lines (account, bucket, delta_milli, ref, created_at) VALUES (?, ?, ?, ?, ?)",
            params![account, b.as_str(), milli, reference, at],
        )?;
    }
    Ok(())
}

fn order(c: &Connection, id: &str) -> anyhow::Result<Option<Order>> {
    Ok(c.query_row("SELECT * FROM fuel_orders WHERE id = ?", [id], order_row).optional()?)
}

fn set_plan(c: &Connection, plan: &str, start: Option<i64>, end: Option<i64>, now: i64, id: &str) -> anyhow::Result<()> {
    c.execute(
        "UPDATE fuel_accounts SET plan = ?, period_start = ?, period_end = ?, next_plan = ?, prepaid_plan = ?, updated_at = ? WHERE id = ?",
        params![plan, start, end, Option::<String>::None, Option::<String>::None, now, id],
    )?;
    Ok(())
}

fn set_key(c: &Connection, key: Option<&str>, now: i64, id: &str) -> anyhow::Result<()> {
    c.execute("UPDATE fuel_accounts SET allowance_key = ?, updated_at = ? WHERE id = ?", params![key, now, id])?;
    Ok(())
}

fn set_empty(c: &Connection, at: Option<i64>, id: &str) -> anyhow::Result<()> {
    c.execute("UPDATE fuel_accounts SET empty_at = ? WHERE id = ?", params![at, id])?;
    Ok(())
}

fn close(c: &Connection, status: OrderStatus, now: i64, id: &str) -> anyhow::Result<usize> {
    Ok(c.execute(
        "UPDATE fuel_orders SET status = ?, updated_at = ? WHERE id = ? AND status IN ('creating', 'pending')",
        params![status.as_str(), now, id],
    )?)
}

/// Applies what time has decided for a paid plan: a prepaid renewal, a downgrade, the end of the grace period.
fn advance(c: &Connection, mut a: Account, now: i64) -> anyhow::Result<Account> {
    let mut changed = false;
    for _ in 0..24 {
        let Some(end) = a.period_end else { break };
        if !is_paid(a.plan) || now < end {
            break;
        }
        if let Some(prepaid) = a.prepaid_plan {
            set_plan(c, prepaid.as_str(), Some(end), Some(add_month(end)), now, &a.id)?;
        } else if a.next_plan == Some(PlanId::R1) || now >= end + GRACE_MS {
            set_plan(c, "r1", None, None, now, &a.id)?;
        } else {
            break; // in the grace period: the plan stays until it is renewed or the grace ends
        }
        a = must_row(c, &a.id)?;
        changed = true;
    }
    if changed { must_row(c, &a.id) } else { Ok(a) }
}

/// The allowance period an account is in now, and how much fuel it brings.
fn period_of(a: &Account, now: i64) -> PeriodInfo {
    let p = plan(a.plan);
    if p.period == Period::Day {
        return PeriodInfo { key: format!("d:{}", utc_day(now)), amount: p.allowance as i64, ends_at: Some(next_utc_midnight(now)) };
    }
    if let Some(end) = a.period_end
        && now < end
    {
        let start = a.period_start.map_or_else(|| "null".to_string(), |s| s.to_string());
        return PeriodInfo { key: format!("p:{start}"), amount: p.allowance as i64, ends_at: Some(end) };
    }
    // grace: no monthly fuel until renewed
    let end = a.period_end.map_or_else(|| "null".to_string(), |s| s.to_string());
    PeriodInfo { key: format!("g:{end}"), amount: 0, ends_at: None }
}

/// Brings an account up to date (plan changes, the period's allowance). Safe to call any time.
fn sync(c: &Connection, id: &str, now: i64) -> anyhow::Result<Option<Account>> {
    in_tx(c, || {
        let Some(a) = row(c, id)? else { return Ok(None) };
        let mut a = advance(c, a, now)?;
        let p = period_of(&a, now);
        if a.allowance_key.as_deref() != Some(p.key.as_str()) {
            let left = bucket(c, id, Bucket::Allowance)?;
            let old = a.allowance_key.as_deref().unwrap_or("none");
            // The old period's allowance expires; the new one starts full.
            if left > 0 {
                line(c, id, Bucket::Allowance, -left, &format!("expire:{id}:{old}:{}", p.key), now)?;
            }
            if left < 0 {
                line(c, id, Bucket::Allowance, -left, &format!("fix:{id}:{old}:{}", p.key), now)?;
            }
            if p.amount > 0 {
                line(c, id, Bucket::Allowance, p.amount * MILLI, &format!("grant:{id}:{}", p.key), now)?;
            }
            set_key(c, Some(&p.key), now, id)?;
            a = must_row(c, id)?;
        }
        Ok(Some(a))
    })
}

fn balances(c: &Connection, id: &str, now: i64) -> anyhow::Result<Balances> {
    sync(c, id, now)?;
    let mut st = c.prepare("SELECT bucket, COALESCE(SUM(delta_milli), 0) AS n FROM fuel_lines WHERE account = ? GROUP BY bucket")?;
    let (mut allowance, mut bought) = (0i64, 0i64);
    for r in st.query_map([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
        let (b, n) = r?;
        if b == "allowance" {
            allowance = n;
        } else {
            bought = n;
        }
    }
    let (allowance, bought) = (allowance.max(0), bought.max(0));
    Ok(Balances { allowance, bought, total: allowance + bought })
}

/// Applies a paid plan order to its account (inside the crediting transaction).
fn apply_plan(c: &Connection, o: &Order, now: i64) -> anyhow::Result<()> {
    let a = advance(c, must_row(c, &o.account)?, now)?;
    let target = o.plan.context("plan order without a plan")?.as_str();
    let renewing = o.purpose == Some(OrderPurpose::Renew) && is_paid(a.plan) && a.period_end == o.for_period;
    match a.period_end {
        Some(end) if renewing && now < end => {
            // Paid before the period ended: the next month starts when this one ends.
            c.execute("UPDATE fuel_accounts SET prepaid_plan = ?, updated_at = ? WHERE id = ?", params![target, now, a.id])?;
        }
        Some(end) if renewing => {
            // Paid during the grace period: the new month follows the old one without a gap.
            let (mut start, mut stop) = (end, add_month(end));
            while stop <= now {
                start = stop;
                stop = add_month(start);
            }
            set_plan(c, target, Some(start), Some(stop), now, &a.id)?;
        }
        _ => {
            // A new plan or an upgrade (or a late renewal after the plan already ended): a month from now.
            set_plan(c, target, Some(now), Some(add_month(now)), now, &a.id)?;
        }
    }
    set_empty(c, None, &a.id)?;
    sync(c, &a.id, now)?;
    Ok(())
}

fn ensure_account(c: &Connection, id: &str, email: &str, now: i64) -> anyhow::Result<Account> {
    let tier = if id.starts_with("ip:") { Tier::Anon } else { Tier::R1 };
    in_tx(c, || {
        c.execute(
            "INSERT OR IGNORE INTO fuel_accounts (id, email, plan, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            params![id, email, tier.as_str(), now, now],
        )?;
        if !email.is_empty() {
            c.execute("UPDATE fuel_accounts SET email = ?, updated_at = ? WHERE id = ? AND email != ?", params![email, now, id, email])?;
        }
        if tier == Tier::Anon {
            // keeps it from being purged while in use
            let key = must_row(c, id)?.allowance_key;
            set_key(c, key.as_deref(), now, id)?;
        }
        Ok(())
    })?;
    sync(c, id, now)?.with_context(|| format!("fuel account {id} is gone"))
}

/// `burn` on a connection (inside [`Ledger::tx`] or not).
pub fn burn_in(c: &Connection, id: &str, milli: i64, reference: &str, now: i64) -> anyhow::Result<Burned> {
    if milli < 0 {
        bail!("burn needs a whole amount of 0 or more");
    }
    in_tx(c, || {
        sync(c, id, now)?;
        let a = bucket(c, id, Bucket::Allowance)?.max(0);
        let b = bucket(c, id, Bucket::Bought)?.max(0);
        let r = format!("burn:{reference}");
        if has_ref(c, &r)? {
            return Ok(Burned { taken: 0, short: 0, left: a + b });
        }
        let from_a = a.min(milli);
        let from_b = b.min(milli - from_a);
        line(c, id, Bucket::Allowance, -from_a, &r, now)?;
        line(c, id, Bucket::Bought, -from_b, &r, now)?;
        Ok(Burned { taken: from_a + from_b, short: milli - from_a - from_b, left: a + b - from_a - from_b })
    })
}

/// `addUsage` on a connection (inside [`Ledger::tx`] or not).
pub fn add_usage_in(c: &Connection, id: &str, ws: &str, u: &Usage, fuel: i64, now: i64) -> anyhow::Result<()> {
    c.execute(
        "INSERT INTO fuel_usage (account, day, ws, cpu_ms, mem_mb_ms, egress_bytes, fuel_milli) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account, day, ws) DO UPDATE SET cpu_ms = cpu_ms + excluded.cpu_ms, mem_mb_ms = mem_mb_ms + excluded.mem_mb_ms,
      egress_bytes = egress_bytes + excluded.egress_bytes, fuel_milli = fuel_milli + excluded.fuel_milli",
        params![id, utc_day(now), ws, js_round(u.cpu_ms) as i64, js_round(u.mem_mb_ms) as i64, js_round(u.egress_bytes) as i64, fuel],
    )?;
    Ok(())
}

/// `meter.set` on a connection (inside [`Ledger::tx`] or not).
pub fn meter_set_in(c: &Connection, key: &str, started: &str, value: i64, at: i64) -> anyhow::Result<()> {
    c.execute(
        "INSERT INTO fuel_meter (key, started, value, at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET started = excluded.started, value = excluded.value, at = excluded.at",
        params![key, started, value, at],
    )?;
    Ok(())
}

fn create_tables(c: &Connection) -> anyhow::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS fuel_accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL DEFAULT '',
    plan TEXT NOT NULL CHECK (plan IN ('anon', 'r1', 'r2', 'r3')),
    period_start INTEGER,
    period_end INTEGER,
    next_plan TEXT,
    prepaid_plan TEXT,
    allowance_key TEXT,
    empty_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE TABLE IF NOT EXISTS fuel_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL,
    bucket TEXT NOT NULL CHECK (bucket IN ('allowance', 'bought')),
    delta_milli INTEGER NOT NULL CHECK (delta_milli != 0),
    ref TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (ref, bucket)
  );
CREATE INDEX IF NOT EXISTS fuel_lines_account ON fuel_lines (account, bucket);
CREATE INDEX IF NOT EXISTS fuel_lines_created ON fuel_lines (created_at);
CREATE TABLE IF NOT EXISTS fuel_usage (
    account TEXT NOT NULL,
    day TEXT NOT NULL,
    ws TEXT NOT NULL,
    cpu_ms INTEGER NOT NULL DEFAULT 0,
    mem_mb_ms INTEGER NOT NULL DEFAULT 0,
    egress_bytes INTEGER NOT NULL DEFAULT 0,
    fuel_milli INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account, day, ws)
  );
CREATE TABLE IF NOT EXISTS fuel_meter (
    key TEXT PRIMARY KEY,
    started TEXT NOT NULL,
    value INTEGER NOT NULL,
    at INTEGER NOT NULL
  );
CREATE TABLE IF NOT EXISTS fuel_projects (
    ws TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    size TEXT NOT NULL,
    disk_mb INTEGER,
    created_at INTEGER NOT NULL
  );
CREATE INDEX IF NOT EXISTS fuel_projects_account ON fuel_projects (account);
CREATE TABLE IF NOT EXISTS fuel_orders (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    price_micros INTEGER NOT NULL,
    fuel_milli INTEGER NOT NULL,
    status TEXT NOT NULL,
    charge_id TEXT UNIQUE,
    approval_url TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );",
    )?;
    let cols: Vec<String> = {
        let mut st = c.prepare("PRAGMA table_info(fuel_orders)")?;
        st.query_map([], |r| r.get::<_, String>(1))?.collect::<Result<_, _>>()?
    };
    let has = |n: &str| cols.iter().any(|c| c == n);
    if !has("kind") {
        c.execute_batch("ALTER TABLE fuel_orders ADD COLUMN kind TEXT NOT NULL DEFAULT 'topup'")?;
    }
    if !has("plan") {
        c.execute_batch("ALTER TABLE fuel_orders ADD COLUMN plan TEXT")?;
    }
    if !has("purpose") {
        c.execute_batch("ALTER TABLE fuel_orders ADD COLUMN purpose TEXT")?;
    }
    if !has("for_period") {
        c.execute_batch("ALTER TABLE fuel_orders ADD COLUMN for_period INTEGER")?;
    }
    // One unfinished order of each kind per account: a double click or two tabs cannot ask for two payments.
    c.execute_batch(
        "DROP INDEX IF EXISTS fuel_orders_open;
CREATE UNIQUE INDEX IF NOT EXISTS fuel_orders_open_kind ON fuel_orders (account, kind) WHERE status IN ('creating', 'pending');
CREATE TABLE IF NOT EXISTS fuel_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    )?;

    // 1.5.0 kept top-ups in fuel_ledger: carry them over once, as bought fuel (the old table is left as it was).
    let has_old = c
        .query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fuel_ledger'", [], |_| Ok(()))
        .optional()?
        .is_some();
    let done = c.query_row("SELECT 1 FROM fuel_meta WHERE key = 'lines_v2'", [], |_| Ok(())).optional()?.is_some();
    if has_old && !done {
        in_tx(c, || {
            c.execute_batch(
                "INSERT OR IGNORE INTO fuel_lines (account, bucket, delta_milli, ref, created_at)
        SELECT account, 'bought', delta_milli, kind || ':' || ref, created_at FROM fuel_ledger;
INSERT OR IGNORE INTO fuel_accounts (id, plan, created_at, updated_at)
        SELECT DISTINCT account, 'r1', MIN(created_at), MIN(created_at) FROM fuel_ledger GROUP BY account;",
            )?;
            c.execute("INSERT INTO fuel_meta (key, value) VALUES ('lines_v2', ?)", [now_ms().to_string()])?;
            Ok(())
        })?;
    }
    Ok(())
}

fn open_of(c: &Connection, account: &str, kind: OrderKind) -> anyhow::Result<Option<Order>> {
    Ok(c.query_row(
        "SELECT * FROM fuel_orders WHERE account = ? AND kind = ? AND status IN ('creating', 'pending')",
        params![account, kind.as_str()],
        order_row,
    )
    .optional()?)
}

/// The ledger over the shared database connection.
#[derive(Clone)]
pub struct Ledger {
    store: Store,
}

impl Ledger {
    /// `openLedger(db)`: creates and migrates the `fuel_*` tables (including the 1.5.0 `fuel_ledger` carry-over).
    pub fn open(store: &Store) -> anyhow::Result<Self> {
        let ledger = Ledger { store: store.clone() };
        ledger.with(create_tables)?;
        Ok(ledger)
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> anyhow::Result<T>) -> anyhow::Result<T> {
        self.store.with_conn(|c| Ok(f(c)))?
    }

    /// Runs `f` in one IMMEDIATE transaction (or the one already open). Use the `*_in` functions inside.
    pub fn tx<T>(&self, f: impl FnOnce(&rusqlite::Connection) -> anyhow::Result<T>) -> anyhow::Result<T> {
        self.with(|c| in_tx(c, || f(c)))
    }
    /// Advances renewals, downgrades and the daily allowance; returns the account as it is now.
    pub fn sync(&self, id: &str, now: i64) -> anyhow::Result<Option<Account>> {
        self.with(|c| sync(c, id, now))
    }
    pub fn balances(&self, id: &str, now: i64) -> anyhow::Result<Balances> {
        self.with(|c| balances(c, id, now))
    }
    pub fn period(&self, id: &str, now: i64) -> anyhow::Result<Option<PeriodInfo>> {
        Ok(self.sync(id, now)?.map(|a| period_of(&a, now)))
    }
    pub fn account(&self, id: &str, now: i64) -> anyhow::Result<Option<Account>> {
        self.sync(id, now)
    }
    /// A KmerHosting account (Runverse 1 the first time) or an anonymous address ("ip:<hash>").
    pub fn ensure_account(&self, id: &str, email: &str, now: i64) -> anyhow::Result<Account> {
        self.with(|c| ensure_account(c, id, email, now))
    }
    pub fn paid_accounts(&self) -> anyhow::Result<Vec<String>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT id FROM fuel_accounts WHERE plan IN ('r2', 'r3')")?;
            Ok(st.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?)
        })
    }
    /// What follows the current paid month; false when the account has no paid plan.
    pub fn set_next_plan(&self, id: &str, next: Option<PlanId>, now: i64) -> anyhow::Result<bool> {
        self.with(|c| {
            let Some(a) = sync(c, id, now)? else { return Ok(false) };
            if !is_paid(a.plan) {
                return Ok(false);
            }
            let next = next.filter(|n| Tier::from(*n) != a.plan);
            c.execute("UPDATE fuel_accounts SET next_plan = ?, updated_at = ? WHERE id = ?", params![next.map(PlanId::as_str), now, id])?;
            Ok(true)
        })
    }
    pub fn mark_empty(&self, id: &str, at: Option<i64>) -> anyhow::Result<()> {
        self.with(|c| set_empty(c, at, id))
    }
    /// Can the renewal of the current paid period be paid now?
    pub fn renewable(&self, a: &Account, now: i64) -> bool {
        is_paid(a.plan)
            && a.prepaid_plan.is_none()
            && a.next_plan != Some(PlanId::R1)
            && a.period_end.is_some_and(|end| now >= end - RENEW_WINDOW_MS && now < end + GRACE_MS)
    }
    /// Takes fuel for one piece of usage (`reference` names it): from the allowance first, then bought fuel,
    /// never below zero. Returns what was taken and what could not be (short). The same ref is never taken twice.
    pub fn burn(&self, id: &str, milli: i64, reference: &str, now: i64) -> anyhow::Result<Burned> {
        self.with(|c| burn_in(c, id, milli, reference, now))
    }
    /// Records usage for the account page (fuel already taken with burn).
    pub fn add_usage(&self, id: &str, ws: &str, u: &Usage, fuel: i64, now: i64) -> anyhow::Result<()> {
        self.with(|c| add_usage_in(c, id, ws, u, fuel, now))
    }
    pub fn usage(&self, id: &str, since_day: &str) -> anyhow::Result<Vec<UsageRow>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT day, ws, cpu_ms, mem_mb_ms, egress_bytes, fuel_milli FROM fuel_usage WHERE account = ? AND day >= ? ORDER BY day DESC, ws",
            )?;
            let rows = st.query_map(params![id, since_day], |r| {
                Ok(UsageRow {
                    day: r.get(0)?,
                    ws: r.get(1)?,
                    cpu_ms: r.get(2)?,
                    mem_mb_ms: r.get(3)?,
                    egress_bytes: r.get(4)?,
                    fuel_milli: r.get(5)?,
                })
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
    }
    /// `meter.get`: the last counter read for a key, with the container start it belongs to.
    pub fn meter_get(&self, key: &str) -> anyhow::Result<Option<MeterRow>> {
        self.with(|c| {
            Ok(c.query_row("SELECT started, value, at FROM fuel_meter WHERE key = ?", [key], |r| {
                Ok(MeterRow { started: r.get(0)?, value: r.get(1)?, at: r.get(2)? })
            })
            .optional()?)
        })
    }
    pub fn meter_set(&self, key: &str, started: &str, value: i64, at: i64) -> anyhow::Result<()> {
        self.with(|c| meter_set_in(c, key, started, value, at))
    }
    /// `meter.purge`: forgets counters last read before `before`.
    pub fn meter_purge(&self, before: i64) -> anyhow::Result<usize> {
        self.with(|c| Ok(c.execute("DELETE FROM fuel_meter WHERE at < ?", [before])?))
    }
    pub fn project(&self, ws: &str) -> anyhow::Result<Option<ProjectRow>> {
        self.with(|c| {
            Ok(c.query_row("SELECT ws, account, size, disk_mb FROM fuel_projects WHERE ws = ?", [ws], |r| {
                Ok(ProjectRow { ws: r.get(0)?, account: r.get(1)?, size: r.get(2)?, disk_mb: r.get(3)? })
            })
            .optional()?)
        })
    }
    /// The account's projects that still exist (joined with the workspaces table), newest first.
    pub fn projects(&self, account: &str) -> anyhow::Result<Vec<AccountProject>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT p.ws, p.size, p.created_at, w.template FROM fuel_projects p JOIN workspaces w ON w.id = p.ws WHERE p.account = ? ORDER BY p.created_at DESC",
            )?;
            let rows = st.query_map([account], |r| {
                Ok(AccountProject { ws: r.get(0)?, size: r.get(1)?, created_at: r.get(2)?, template: r.get(3)? })
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
    }
    pub fn project_count(&self, account: &str) -> anyhow::Result<u64> {
        self.with(|c| {
            let n: i64 = c.query_row(
                "SELECT COUNT(*) AS n FROM fuel_projects p JOIN workspaces w ON w.id = p.ws WHERE p.account = ?",
                [account],
                |r| r.get(0),
            )?;
            Ok(n.max(0) as u64)
        })
    }
    pub fn add_project(&self, ws: &str, account: &str, size: &str) -> anyhow::Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT OR IGNORE INTO fuel_projects (ws, account, size, created_at) VALUES (?, ?, ?, ?)",
                params![ws, account, size, now_ms()],
            )?;
            Ok(())
        })
    }
    pub fn set_size(&self, ws: &str, account: &str, size: &str) -> anyhow::Result<bool> {
        self.with(|c| Ok(c.execute("UPDATE fuel_projects SET size = ? WHERE ws = ? AND account = ?", params![size, ws, account])? > 0))
    }
    pub fn set_disk(&self, ws: &str, mb: f64) -> anyhow::Result<()> {
        self.with(|c| {
            c.execute("UPDATE fuel_projects SET disk_mb = ? WHERE ws = ?", params![mb, ws])?;
            Ok(())
        })
    }
    /// Forgets projects whose workspace is gone.
    pub fn forget_projects(&self) -> anyhow::Result<usize> {
        self.with(|c| Ok(c.execute("DELETE FROM fuel_projects WHERE ws NOT IN (SELECT id FROM workspaces)", [])?))
    }
    /// The anonymous demo keeps only a few days of data. Returns the number of rows deleted.
    pub fn purge_anon(&self, now: i64) -> anyhow::Result<usize> {
        let before = now - ANON_KEEP_MS;
        self.tx(|c| {
            Ok(c.execute("DELETE FROM fuel_lines WHERE account LIKE 'ip:%' AND created_at < ?", [before])?
                + c.execute("DELETE FROM fuel_usage WHERE account LIKE 'ip:%' AND day < ?", [utc_day(before)])?
                + c.execute("DELETE FROM fuel_accounts WHERE plan = 'anon' AND updated_at < ?", [before])?)
        })
    }
    pub fn order(&self, id: &str) -> anyhow::Result<Option<Order>> {
        self.with(|c| order(c, id))
    }
    /// The account's last 20 orders, newest first.
    pub fn orders(&self, account: &str) -> anyhow::Result<Vec<Order>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT * FROM fuel_orders WHERE account = ? ORDER BY created_at DESC LIMIT 20")?;
            Ok(st.query_map([account], order_row)?.collect::<Result<_, _>>()?)
        })
    }
    /// Unfinished orders, oldest first.
    pub fn open_orders(&self, limit: usize) -> anyhow::Result<Vec<Order>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT * FROM fuel_orders WHERE status IN ('creating', 'pending') ORDER BY updated_at LIMIT ?")?;
            Ok(st.query_map([limit as i64], order_row)?.collect::<Result<_, _>>()?)
        })
    }
    pub fn open_of(&self, account: &str, kind: OrderKind) -> anyhow::Result<Option<Order>> {
        self.with(|c| open_of(c, account, kind))
    }
    /// The account's unfinished order of this kind, or a new one (`fuel` in whole units).
    pub fn open_order(&self, account: &str, price_micros: i64, fuel: i64, extra: OrderExtra) -> anyhow::Result<Order> {
        self.with(|c| {
            let now = now_ms();
            let kind = extra.kind.unwrap_or(OrderKind::Topup);
            c.execute(
                "INSERT INTO fuel_orders (id, account, price_micros, fuel_milli, status, created_at, updated_at, kind, plan, purpose, for_period)
      VALUES (?, ?, ?, ?, 'creating', ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
                params![
                    random_hex(16),
                    account,
                    price_micros,
                    fuel * MILLI,
                    now,
                    now,
                    kind.as_str(),
                    extra.plan.map(PlanId::as_str),
                    extra.purpose.map(OrderPurpose::as_str),
                    extra.for_period
                ],
            )?;
            open_of(c, account, kind)?.context("no open order after creating one")
        })
    }
    pub fn attach_charge(&self, id: &str, charge_id: &str, approval_url: &str) -> anyhow::Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE fuel_orders SET status = 'pending', charge_id = ?, approval_url = ?, updated_at = ? WHERE id = ? AND status = 'creating'",
                params![charge_id, approval_url, now_ms(), id],
            )?;
            Ok(())
        })
    }
    /// Closes an unfinished order (cancelled, expired, failed or review).
    pub fn close_order(&self, id: &str, status: OrderStatus) -> anyhow::Result<()> {
        self.with(|c| close(c, status, now_ms(), id).map(|_| ()))
    }
    pub fn touch(&self, id: &str) -> anyhow::Result<()> {
        self.with(|c| {
            c.execute("UPDATE fuel_orders SET updated_at = ? WHERE id = ?", params![now_ms(), id])?;
            Ok(())
        })
    }
    /// Delivers a paid order (fuel or a plan), once, however many times it is called. True if this call did it.
    pub fn credit(&self, id: &str, now: i64) -> anyhow::Result<bool> {
        self.tx(|c| {
            let Some(o) = order(c, id)? else { return Ok(false) };
            if o.status != OrderStatus::Pending {
                return Ok(false);
            }
            if close(c, OrderStatus::Paid, now, id)? != 1 {
                return Ok(false);
            }
            if o.kind == OrderKind::Plan {
                if !o.plan.is_some_and(is_paid) {
                    bail!("order {id} has no paid plan");
                }
                apply_plan(c, &o, now)?;
            } else {
                // Quirk kept from the TS: the order stays marked paid when its line already exists.
                if has_ref(c, &format!("topup:{id}"))? {
                    return Ok(false);
                }
                line(c, &o.account, Bucket::Bought, o.fuel_milli, &format!("topup:{id}"), now)?;
                set_empty(c, None, &o.account)?;
            }
            Ok(true)
        })
    }
    /// The install's cookie and anonymous-id secret, made once and kept in `fuel_meta`.
    pub fn secret(&self) -> anyhow::Result<String> {
        self.with(|c| {
            c.execute("INSERT OR IGNORE INTO fuel_meta (key, value) VALUES (?, ?)", params!["secret", random_hex(32)])?;
            Ok(c.query_row("SELECT value FROM fuel_meta WHERE key = ?", ["secret"], |r| r.get(0))?)
        })
    }
}
