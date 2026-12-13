//! Port of api/src/fuel/topup.ts: orders paid through KmerHosting (top-ups and plan months).
//!
//! An order's life: creating -> pending -> paid (or closed). Fuel is added only after Runverse itself has
//! asked KmerHosting about the payment: nothing a browser or a return address says is taken as proof.

use std::sync::Arc;

use super::config::FuelConfig;
use super::kmerhosting::{Charge, ChargeStatus, KmerHostingApi, KmerHostingError};
use super::ledger::{Ledger, MILLI, Order, OrderExtra, OrderKind, OrderPurpose, OrderStatus};
use super::page::{day, milli_str};
use super::plans::{PlanId, plan};
use crate::config::now_ms;

const GIVE_UP_MS: i64 = 24 * 3_600_000;

/// Payments cannot be asked for right now (KmerHosting down or refusing, or another payment waiting).
#[derive(Debug, Clone, thiserror::Error)]
#[error("{0}")]
pub struct Unavailable(pub String);

/// What to buy: a fuel pack, or a month of a paid plan. Built on the server only.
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

/// The charge belongs to this order: same reference, customer, amount and currency.
fn mine(o: &Order, c: &Charge) -> bool {
    c.reference == o.id && c.customer_id.to_lowercase() == o.account && c.amount_micros == o.price_micros as f64 && c.currency == "USD"
}

impl Topups {
    pub fn new(config: FuelConfig, ledger: Ledger, api: Arc<dyn KmerHostingApi>) -> Self {
        Topups { config, ledger, api }
    }

    /// An approval page is only followed on KmerHosting's own site.
    fn approval_page(&self, value: &str) -> Option<String> {
        let page = url::Url::parse(value).ok()?;
        let theirs = url::Url::parse(&self.config.authorize_url).ok()?;
        (page.origin() == theirs.origin() && page.origin().is_tuple()).then(|| page.to_string())
    }

    async fn create(&self, o: &Order) -> anyhow::Result<Result<(), KmerHostingError>> {
        let description = match (o.kind, o.plan) {
            (OrderKind::Plan, Some(p)) => {
                let from = match (o.purpose, o.for_period) {
                    (Some(OrderPurpose::Renew), Some(at)) if at != 0 => format!(" from {}", day(at)),
                    _ => String::new(),
                };
                format!("Runverse: {}, one month{from}", plan(p).name)
            }
            _ => format!("Runverse: {} Compute Fuel", milli_str(o.fuel_milli, 3)),
        };
        let c = match self.api.create_charge(o, &description, &format!("{}/api/fuel", self.config.public_url)).await {
            Ok(c) => c,
            Err(e) => return Ok(Err(e)),
        };
        match self.approval_page(&c.approval_url) {
            Some(page) if mine(o, &c) => {
                self.ledger.attach_charge(&o.id, &c.id, &page)?;
                Ok(Ok(()))
            }
            _ => Ok(Err(KmerHostingError::new(0, "KmerHosting sent a payment request that does not match the order"))),
        }
    }

    /// Brings one order up to date. Safe to call at any time, as often as wanted.
    pub async fn refresh(&self, id: &str) -> anyhow::Result<()> {
        let Some(o) = self.ledger.order(id)? else { return Ok(()) };
        if !o.status.open() {
            return Ok(());
        }
        let outcome = if o.status == OrderStatus::Creating {
            // No answer last time: the same Idempotency-Key gets the same payment request, never a second one.
            self.create(&o).await?
        } else {
            match self.api.get_charge(o.charge_id.as_deref().unwrap_or("")).await {
                Ok(c) => {
                    if Some(c.id.as_str()) != o.charge_id.as_deref() || !mine(&o, &c) {
                        if c.status == ChargeStatus::Paid {
                            self.ledger.close_order(&o.id, OrderStatus::Review)?;
                        }
                        tracing::error!(order = %o.id, "fuel: the payment does not match the order, nothing credited");
                    } else {
                        match c.status {
                            ChargeStatus::Paid => {
                                self.ledger.credit(&o.id, now_ms())?;
                            }
                            ChargeStatus::Cancelled => self.ledger.close_order(&o.id, OrderStatus::Cancelled)?,
                            ChargeStatus::Expired => self.ledger.close_order(&o.id, OrderStatus::Expired)?,
                            ChargeStatus::Failed => self.ledger.close_order(&o.id, OrderStatus::Failed)?,
                            ChargeStatus::Pending => self.ledger.touch(&o.id)?,
                        }
                    }
                    Ok(())
                }
                Err(e) => Err(e),
            }
        };
        if let Err(error) = outcome {
            // A refused new request is closed. A request that exists stays open: it may have been paid.
            // After a day without an answer it is dropped too: nobody was ever shown a page to approve it.
            if o.status == OrderStatus::Creating && (error.refused() || now_ms() - o.created_at > GIVE_UP_MS) {
                self.ledger.close_order(&o.id, OrderStatus::Failed)?;
            } else {
                self.ledger.touch(&o.id)?;
            }
            tracing::warn!(order = %o.id, status = error.status, "fuel: {}", error.message);
        }
        Ok(())
    }

    /// Opens (or reuses) the account's order of this kind and returns the KmerHosting approval page.
    /// Fails with [`Unavailable`] (downcast it) when no payment can be asked for.
    pub async fn start(&self, account: &str, spec: OrderSpec) -> anyhow::Result<String> {
        let same = |o: &Order| {
            o.price_micros == spec.price_micros
                && o.fuel_milli == spec.fuel * MILLI
                && o.plan == spec.plan
                && o.purpose == spec.purpose
                && o.for_period == spec.for_period
        };
        let make = || {
            self.ledger.open_order(
                account,
                spec.price_micros,
                spec.fuel,
                OrderExtra { kind: Some(spec.kind), plan: spec.plan, purpose: spec.purpose, for_period: spec.for_period },
            )
        };
        let mut o = make()?;
        if o.status == OrderStatus::Pending {
            self.refresh(&o.id).await?; // it may have been paid or have expired since it was shown
            o = self.ledger.order(&o.id)?.unwrap_or(o);
            if o.status != OrderStatus::Pending {
                o = make()?;
            }
        }
        if !same(&o) {
            // A different order is open (another plan, or a top-up asked in another tab). It may already exist at
            // KmerHosting, so it is never dropped here: the customer approves or cancels it there.
            return Err(Unavailable(
                "Another payment is waiting for your approval on KmerHosting. Approve or cancel it there first (it also expires after an hour). Nothing was charged.".into(),
            )
            .into());
        }
        if o.status == OrderStatus::Creating {
            self.refresh(&o.id).await?;
        }
        match self.ledger.order(&o.id)? {
            Some(now) if now.status == OrderStatus::Pending && now.approval_url.as_deref().is_some_and(|u| !u.is_empty()) => {
                Ok(now.approval_url.unwrap_or_default())
            }
            _ => Err(Unavailable("Payments are not available right now. Nothing was charged.".into()).into()),
        }
    }

    /// Checks one order with KmerHosting and credits it when paid.
    pub async fn check(&self, order: &Order) -> anyhow::Result<()> {
        self.refresh(&order.id).await
    }

    /// Checks the account's open orders (after the return from KmerHosting, or just looking).
    pub async fn settle(&self, account: &str) -> anyhow::Result<()> {
        for o in self.ledger.orders(account)? {
            if o.status.open() {
                self.refresh(&o.id).await?;
            }
        }
        Ok(())
    }

    /// The periodic pass over unfinished orders: payments approved while nobody was looking at the page.
    pub async fn sweep(&self) -> anyhow::Result<()> {
        for o in self.ledger.open_orders(20)? {
            self.refresh(&o.id).await?;
        }
        Ok(())
    }
}
