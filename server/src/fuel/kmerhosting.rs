//! Port of api/src/fuel/kmerhosting.ts: the KmerHosting OAuth (PKCE) sign-in and payment API.
#![allow(unused_variables)]

use serde::Deserialize;

use super::config::FuelConfig;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChargeStatus {
    Pending,
    Paid,
    Cancelled,
    Expired,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Charge {
    pub id: String,
    pub status: ChargeStatus,
    pub customer_id: String,
    pub amount_micros: i64,
    pub currency: String,
    pub reference: String,
    pub approval_url: String,
}

/// status 0: no usable answer (network, timeout, bad body).
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct KmerHostingError {
    pub status: u16,
    pub message: String,
}

impl KmerHostingError {
    /// KmerHosting understood and refused: the same request will not work later.
    pub fn refused(&self) -> bool {
        todo!("port of api/src/fuel/kmerhosting.ts:KmerHostingError.refused")
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct KhUser {
    pub id: String,
    pub email: String,
}

/// Something that talks to KmerHosting; replaced in tests.
#[async_trait::async_trait]
pub trait KmerHostingApi: Send + Sync {
    /// Trades the OAuth code for the account it belongs to (and revokes the token).
    async fn account(&self, code: &str, verifier: &str, redirect_uri: &str) -> Result<KhUser, KmerHostingError>;
    async fn create_charge(&self, order: &super::ledger::Order, description: &str, return_url: &str) -> Result<Charge, KmerHostingError>;
    async fn get_charge(&self, id: &str) -> Result<Charge, KmerHostingError>;
}

/// The real client.
pub struct KmerHosting {
    pub config: FuelConfig,
    pub http: reqwest::Client,
}

impl KmerHosting {
    pub fn new(config: FuelConfig, http: reqwest::Client) -> Self {
        KmerHosting { config, http }
    }
}

#[async_trait::async_trait]
impl KmerHostingApi for KmerHosting {
    async fn account(&self, code: &str, verifier: &str, redirect_uri: &str) -> Result<KhUser, KmerHostingError> {
        todo!("port of api/src/fuel/kmerhosting.ts:account")
    }
    async fn create_charge(&self, order: &super::ledger::Order, description: &str, return_url: &str) -> Result<Charge, KmerHostingError> {
        todo!("port of api/src/fuel/kmerhosting.ts:createCharge")
    }
    async fn get_charge(&self, id: &str) -> Result<Charge, KmerHostingError> {
        todo!("port of api/src/fuel/kmerhosting.ts:getCharge")
    }
}
