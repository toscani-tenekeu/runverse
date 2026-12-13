//! Port of api/src/fuel/ledger.ts: accounts, fuel lines (allowance and bought buckets), usage, meter
//! counters, projects and orders, in `$DATA_DIR/runverse.db` (tables `fuel_*`). Tables are made only
//! when hosted plans are on.
#![allow(unused_variables, dead_code)]

use serde::Serialize;

use super::plans::{PlanId, Tier, Usage};
use crate::store::Store;

pub const MILLI: i64 = 1000;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderKind {
    Topup,
    Plan,
}

/// start: a new plan (or an upgrade) from the moment it is paid. renew: the next month of the current plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderPurpose {
    Start,
    Renew,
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
    pub period_start: Option<i64>,
    pub period_end: Option<i64>,
    pub next_plan: Option<PlanId>,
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
    pub disk_mb: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AccountProject {
    pub ws: String,
    pub size: String,
    pub created_at: i64,
    pub template: String,
}

#[derive(Debug, Clone, Default)]
pub struct OrderExtra {
    pub kind: Option<OrderKind>,
    pub plan: Option<PlanId>,
    pub purpose: Option<OrderPurpose>,
    pub for_period: Option<i64>,
}

/// The ledger over the shared database connection.
#[derive(Clone)]
pub struct Ledger {
    store: Store,
}

impl Ledger {
    /// `openLedger(db)`: creates and migrates the `fuel_*` tables (including the 1.5.0 `fuel_ledger` carry-over).
    pub fn open(store: &Store) -> anyhow::Result<Self> {
        todo!("port of api/src/fuel/ledger.ts:openLedger")
    }
    /// Runs `f` in one IMMEDIATE transaction.
    pub fn tx<T>(&self, f: impl FnOnce(&rusqlite::Connection) -> anyhow::Result<T>) -> anyhow::Result<T> {
        todo!("port of api/src/fuel/ledger.ts:tx")
    }
    /// Advances renewals, downgrades and the daily allowance; returns the account as it is now.
    pub fn sync(&self, id: &str, now: i64) -> anyhow::Result<Option<Account>> {
        todo!("port of api/src/fuel/ledger.ts:sync")
    }
    pub fn balances(&self, id: &str, now: i64) -> anyhow::Result<Balances> {
        todo!("port of api/src/fuel/ledger.ts:balances")
    }
    pub fn period(&self, id: &str, now: i64) -> anyhow::Result<Option<PeriodInfo>> {
        todo!("port of api/src/fuel/ledger.ts:period")
    }
    pub fn account(&self, id: &str, now: i64) -> anyhow::Result<Option<Account>> {
        self.sync(id, now)
    }
    pub fn ensure_account(&self, id: &str, email: &str, now: i64) -> anyhow::Result<Account> {
        todo!("port of api/src/fuel/ledger.ts:ensureAccount")
    }
    pub fn paid_accounts(&self) -> anyhow::Result<Vec<String>> {
        todo!("port of api/src/fuel/ledger.ts:paidAccounts")
    }
    pub fn set_next_plan(&self, id: &str, next: Option<PlanId>, now: i64) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:setNextPlan")
    }
    pub fn mark_empty(&self, id: &str, at: Option<i64>) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:markEmpty")
    }
    pub fn renewable(&self, a: &Account, now: i64) -> bool {
        todo!("port of api/src/fuel/ledger.ts:renewable")
    }
    pub fn burn(&self, id: &str, milli: i64, reference: &str, now: i64) -> anyhow::Result<Burned> {
        todo!("port of api/src/fuel/ledger.ts:burn")
    }
    pub fn add_usage(&self, id: &str, ws: &str, u: &Usage, fuel: i64, now: i64) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:addUsage")
    }
    pub fn usage(&self, id: &str, since_day: &str) -> anyhow::Result<Vec<UsageRow>> {
        todo!("port of api/src/fuel/ledger.ts:usage")
    }
    /// `meter.get`: the last counter read for a key, with the container start it belongs to.
    pub fn meter_get(&self, key: &str) -> anyhow::Result<Option<(String, i64)>> {
        todo!("port of api/src/fuel/ledger.ts:meter.get")
    }
    pub fn meter_set(&self, key: &str, started: &str, value: i64, at: i64) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:meter.set")
    }
    pub fn project(&self, ws: &str) -> anyhow::Result<Option<ProjectRow>> {
        todo!("port of api/src/fuel/ledger.ts:project")
    }
    pub fn projects(&self, account: &str) -> anyhow::Result<Vec<AccountProject>> {
        todo!("port of api/src/fuel/ledger.ts:projects")
    }
    pub fn project_count(&self, account: &str) -> anyhow::Result<u64> {
        todo!("port of api/src/fuel/ledger.ts:projectCount")
    }
    pub fn add_project(&self, ws: &str, account: &str, size: &str) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:addProject")
    }
    pub fn set_size(&self, ws: &str, account: &str, size: &str) -> anyhow::Result<bool> {
        todo!("port of api/src/fuel/ledger.ts:setSize")
    }
    pub fn set_disk(&self, ws: &str, mb: u64) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:setDisk")
    }
    pub fn forget_projects(&self) -> anyhow::Result<usize> {
        todo!("port of api/src/fuel/ledger.ts:forgetProjects")
    }
    pub fn purge_anon(&self, now: i64) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:purgeAnon")
    }
    pub fn orders(&self, account: &str) -> anyhow::Result<Vec<Order>> {
        todo!("port of api/src/fuel/ledger.ts:orders")
    }
    /// Unfinished orders, oldest first.
    pub fn open_orders(&self, limit: usize) -> anyhow::Result<Vec<Order>> {
        todo!("port of api/src/fuel/ledger.ts:open")
    }
    pub fn open_of(&self, account: &str, kind: OrderKind) -> anyhow::Result<Option<Order>> {
        todo!("port of api/src/fuel/ledger.ts:openOf")
    }
    pub fn open_order(&self, account: &str, price_micros: i64, fuel: i64, extra: OrderExtra) -> anyhow::Result<Order> {
        todo!("port of api/src/fuel/ledger.ts:openOrder")
    }
    pub fn attach_charge(&self, id: &str, charge_id: &str, approval_url: &str) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:attachCharge")
    }
    pub fn close_order(&self, id: &str, status: OrderStatus) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:closeOrder")
    }
    pub fn touch(&self, id: &str) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/ledger.ts:touch")
    }
    /// Credits a paid order once; false when it was already credited.
    pub fn credit(&self, id: &str, now: i64) -> anyhow::Result<bool> {
        todo!("port of api/src/fuel/ledger.ts:credit")
    }
    /// The install's cookie and anonymous-id secret, made once and kept in `fuel_meta`.
    pub fn secret(&self) -> anyhow::Result<String> {
        todo!("port of api/src/fuel/ledger.ts:secret")
    }
}
