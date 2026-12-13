//! Port of api/src/fuel/page.ts: the account page (balance, plans, top-ups, usage, orders, projects).
#![allow(unused_variables)]

use super::kmerhosting::KhUser;
use super::ledger::{Account, Balances, Order, UsageRow};
use super::plans::{PlanId, Size};

#[derive(Debug, Clone, PartialEq)]
pub struct ViewProject {
    pub id: String,
    pub template: String,
    pub size: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct View {
    pub user: Option<KhUser>,
    pub account: Option<Account>,
    pub balance: Option<Balances>,
    /// The current period's allowance, in milli.
    pub allowance: Option<i64>,
    pub refill_at: Option<i64>,
    pub renewable: Option<bool>,
    /// (price in micros, fuel).
    pub topup: Option<(i64, i64)>,
    pub usage: Vec<UsageRow>,
    pub orders: Vec<Order>,
    pub projects: Vec<ViewProject>,
    pub sizes: Vec<&'static Size>,
    /// A plan picked on the pricing page, to confirm.
    pub confirm: Option<PlanId>,
    pub message: Option<String>,
}

/// The page's HTML.
pub fn page(view: &View) -> String {
    todo!("port of api/src/fuel/page.ts:page")
}
