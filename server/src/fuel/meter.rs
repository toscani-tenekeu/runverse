//! Port of api/src/fuel/meter.ts: reads running projects' CPU, memory and egress counters and burns fuel.
#![allow(unused_variables, dead_code)]

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use super::ledger::Ledger;

#[derive(Debug, Clone, PartialEq)]
pub struct ContainerReading {
    pub id: String,
    pub started_at: String,
    pub cpu_ns: u64,
    pub memory_bytes: u64,
}

/// Where readings come from (Docker in production, a fake in tests).
#[async_trait::async_trait]
pub trait MeterSource: Send + Sync {
    /// Running projects.
    async fn running(&self) -> Vec<String>;
    /// The project's running containers (workspace and databases) with their counters.
    async fn containers(&self, ws: &str) -> anyhow::Result<Vec<ContainerReading>>;
    /// The bridge's rx_bytes, or None when it cannot be read.
    async fn bridge_rx(&self, ws: &str) -> Option<u64>;
}

/// `hostNet(dir)`: reads `<dir>/<bridge>/statistics/rx_bytes` (FUEL_HOST_NET_DIR, default /host/net).
pub struct HostNet {
    pub dir: PathBuf,
}

impl HostNet {
    pub fn rx_bytes(&self, bridge: &str) -> Option<u64> {
        todo!("port of api/src/fuel/meter.ts:hostNet")
    }
}

#[derive(Debug, Default)]
pub struct Tick {
    pub charged: HashMap<String, i64>,
    pub empty: HashSet<String>,
}

/// Who pays for a project (`payerOfWs`).
pub type AccountOf = Box<dyn Fn(&str) -> Option<String> + Send + Sync>;

pub struct Meter {
    pub ledger: Ledger,
    pub source: Box<dyn MeterSource>,
    pub account_of: AccountOf,
    pub interval_ms: u64,
    preview: std::sync::Mutex<HashMap<String, u64>>,
}

impl Meter {
    pub fn new(
        ledger: Ledger,
        source: Box<dyn MeterSource>,
        account_of: AccountOf,
        interval_ms: u64,
    ) -> Self {
        Meter { ledger, source, account_of, interval_ms, preview: Default::default() }
    }
    /// One metering pass: charges every running project and reports accounts whose tank is empty.
    pub async fn tick(&self, now: i64) -> anyhow::Result<Tick> {
        todo!("port of api/src/fuel/meter.ts:tick")
    }
    /// Counts bytes a preview sent (egress through the preview proxy).
    pub fn preview_bytes(&self, ws: &str, n: u64) {
        todo!("port of api/src/fuel/meter.ts:previewBytes")
    }
}
