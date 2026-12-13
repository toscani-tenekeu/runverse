//! Port of api/src/fuel/topup.ts: orders paid through KmerHosting (top-ups and plan months).
#![allow(unused_variables)]

use std::sync::Arc;

use super::config::FuelConfig;
use super::kmerhosting::KmerHostingApi;
use super::ledger::{Ledger, Order, OrderKind, OrderPurpose};
use super::plans::PlanId;

/// Payments cannot be asked for right now (KmerHosting down or refusing).
#[derive(Debug, Clone, thiserror::Error)]
#[error("{0}")]
pub struct Unavailable(pub String);

#[derive(Debug, Clone, PartialEq)]
pub struct OrderSpec {
    pub kind: OrderKind,
    pub price_micros: i64,
    pub fuel: i64,
    pub plan: Option<PlanId>,
    pub purpose: Option<OrderPurpose>,
    pub for_period: Option<i64>,
}

pub struct Topups {
    pub config: FuelConfig,
    pub ledger: Ledger,
    pub api: Arc<dyn KmerHostingApi>,
}

impl Topups {
    pub fn new(config: FuelConfig, ledger: Ledger, api: Arc<dyn KmerHostingApi>) -> Self {
        Topups { config, ledger, api }
    }
    /// Opens (or reuses) the account's order of this kind and returns the KmerHosting approval page.
    pub async fn start(&self, account: &str, spec: OrderSpec) -> anyhow::Result<String> {
        todo!("port of api/src/fuel/topup.ts:start")
    }
    /// Checks one order with KmerHosting and credits it when paid.
    pub async fn check(&self, order: &Order) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/topup.ts:check")
    }
    /// Checks the account's open orders (after the return from KmerHosting).
    pub async fn settle(&self, account: &str) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/topup.ts:settle")
    }
    /// The periodic pass over unfinished orders.
    pub async fn sweep(&self) -> anyhow::Result<()> {
        todo!("port of api/src/fuel/topup.ts:sweep")
    }
}
